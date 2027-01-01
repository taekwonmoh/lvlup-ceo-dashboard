/* Front desk CRM. A new teammate should be able to run today from this screen. */
(function () {
  var rules = window.CrmRules;
  var data = window.CRM_PREVIEW;
  var uiLib = window.CrmUi;
  var esc = uiLib.esc;
  var store = uiLib.load();
  function liveDesk() {
    return window.CRM_LIVE_DESK === true;
  }
  function liveSignedIn() {
    return !!(uiLib.token() || (uiLib.firebaseIdToken && uiLib.firebaseIdToken()));
  }
  function previewRows(key) {
    var rows = data && data[key];
    return Array.isArray(rows) ? rows : [];
  }
  function previewSchools() {
    var rows = previewRows('schools');
    if (rows.length) return rows;
    return (uiLib.schools && uiLib.schools()) || [];
  }
  function previewFinancials() {
    var fin = data && data.financials;
    if (fin && Array.isArray(fin.categories) && fin.categories.length && Array.isArray(fin.soldBy)) return fin;
    return {
      collectedCents: 0,
      lastMonthCents: 0,
      scheduledCents: 0,
      pastDueCents: 0,
      categories: [{ name: 'Tuition', cents: 0 }],
      soldBy: [],
    };
  }
  function profileBoot() {
    var hash = location.hash;
    if (hash === '#member-profile') return 'edit';
    if (hash === '#member-household') return 'household';
    if (hash === '#member-add') return 'add';
    if (hash === '#member-history') return 'history';
    if (hash === '#member-view' || hash === '#member-refund') return 'view';
    return '';
  }

  var openedProfile = profileBoot();
  var ui = {
    tab: openedProfile ? 'people' : ((location.hash === '#metrics' || location.hash === '#growth' || location.hash === '#photos') ? 'people' : (location.hash === '#billing' || location.hash === '#household' || location.hash === '#money') ? 'money' : 'today'),
    toast: null,
    query: '',
    cmdOpen: false,
    cmdQuery: '',
    cmdActive: 0,
    filter: liveDesk() ? 'active' : 'all',
    drawer: '',
    profileNotes: {},
    noteEditId: '',
    editPay: false,
    view: 'day',
    day: store.today,
    draft: '',
    connect: false,
    eventName: '',
    eventType: 'Summer Camp',
    eventDate: store.today,
    eventTime: '09:00',
    eventLocation: store.staffSchool || 'waunakee',
    eventPortal: false,
    eventAllSchools: false,
    eventEditor: '',
    eventFocus: '',
    eventFilter: 'all',
    eventSlug: '',
    eventCapacity: 16,
    eventMemberPrice: '0.00',
    eventGuestPrice: '0.00',
    eventAudience: 'public',
    eventPrograms: [],
    eventOpens: '',
    eventCloses: '',
    eventPromo: '',
    eventWaiver: false,
    eventBlurb: '',
    eventEndDate: '',
    eventEndTime: '',
    eventPhoto: '',
    eventFeatured: false,
    eventHidden: false,
    eventRankAdvancement: false,
    eventTournament: false,
    eventAttendance: {},
    bbSort: 'points-desc',
    bbFilter: 'all',
    bbLive: null,
    bbLiveAt: 0,
    bbCards: {},
    eventSpots: 'precise',
    eventTiers: [],
    eventCalMonth: '',
    schedPane: 'classes',
    privateLessonFilter: 'all',
    privateLessonEditor: '',
    privateLessonInstructors: null,
    privateLessonSlots: null,
    privateLessonsAsked: false,
    privateLessonsError: '',
    privateLessonName: '',
    privateLessonTitle: '',
    privateLessonBio: '',
    privateLessonPhoto: '',
    privateLessonLocations: ['waunakee'],
    privateLessonPrice: '',
    privateLessonDuration: '30',
    privateLessonSort: '100',
    privateLessonActive: true,
    lessonAlerts: null,
    lessonAlertForm: null,
    partyScreen: '',
    partyLeads: '',
    portalTouched: false,
    todayView: 'desk',
    peopleView: openedProfile ? 'members' : ((location.hash === '#metrics' || location.hash === '#growth') ? 'metrics' : (location.hash === '#photos' ? 'photos' : 'members')),
    profileScreen: openedProfile,
    profileId: 'riley',
    profileRole: 'lead',
    profileKids: 1,
    profileConfirm: '',
    profileError: '',
    profileDraft: null,
    profileContacts: null,
    profilePhoto: '',
    profileAddOpen: false,
    profileMatches: null,
    photoFilter: 'pending',
    photoMods: {},
    listScope: 'all',
    quickId: '',
    lifeForm: '',
    holdScroll: false,
    quizId: '',
    quizAnswers: {},
    quizPerson: '',
    qrResult: '',
    remoteStudio: null,
    onePhase: 'daily',
    taskSheet: 'daily',
    moreOpen: false,
    railExpanded: false,
    railCollapsed: false,
    leadPick: '',
    leadOpen: '', // the lead whose profile is open. See ui/lead-profile.js
    classOpen: '',
    reviewLogs: false,
    logCategory: 'booster',
    logMinutes: 15,
    logDesc: '',
    logNote: '',
    logStudent: '',
    logEdit: '',
    oneTitle: '',
    liveNote: 'Live sandbox. Charges are off.',
    chargesOn: false,
    posChargesOn: false,
    liveMembers: null,
    liveMembersState: '',
    liveMembersError: '',
    liveMembersSeq: 0,
    studentSearches: {},
    liveBilling: null,
    billingError: '',
    liveShifts: null,
    signOpen: false,
    qboEntity: 'all',
    qboPeriod: 'month',
    qboFrom: '',
    qboThrough: '',
    qboMap: false,
    qboRemote: null,
    qboLiveKey: '',
    qboLiveError: '',
    qboDraft: null,
    qboMapError: '',
    growthView: 'pulse',
    growthMonth: '2026-11',
    growthScope: 'all',
    spendSchool: 'waunakee',
    spendDraft: {},
    spendError: '',
    askText: '',
    askAnswer: '',
    growthCells: null,
    growthNote: '',
    allowedSchools: null,
    schoolPicked: false,
    remoteTuition: null,
    rosterSchool: 'all',
    program: 'all',
    rosterPage: 1,
    rosterPageSize: 40,
    rosterSelected: {},
    rosterLens: '',
    familyOpen: '',
    familyQuery: '',
    familyPicker: '',
    familyConfirm: '',
    familyLinks: {},
    // Event roster add form: '' | 'member' | 'guest' (the Manage & roster sheet).
    rosterAdd: '',
    rosterMoveEvent: '',
    rosterMoveRid: '',
    rosterMoveTarget: '',
    rosterMoveTargets: null,
    campSchool: 'all',
    sessionId: '',
    // HQ Home summary (GET /v1/hq/summary), sample fallback when demo/offline.
    hqLive: null,
    hqDetail: '',
    actorEmail: '',
    actorFirstName: '',
    actorName: '',
    crmToday: null,
    crmTodayError: '',
    liveEventsError: '',
    outboundMode: 'test',
    // Live staff messages. Off until /v1/health says the API can send them.
    liveChannels: [],
    msgReview: null,
    msgSendId: '',
    msgSendKey: '',
    liveThreads: null,
    liveThreadsError: '',
    thread: null,
    replyChannel: 'sms',
    replyBusy: false,
    liveSessions: null,
    liveLeads: null,
    liveSessionRoster: null,
    // Members pipeline board (GET /v1/members/pipeline).
    pipelineBucket: 'leads',
    pipelineLive: null,
    pipelineBusy: '',
    // Event-registration segment on the pipeline list (GET /v1/events/admin for the
    // picker). '' = no event filter (all students); mode 'registered'|'not_registered'.
    pipelineEvents: null,
    pipelineEventId: '',
    pipelineEventMode: 'registered',
    pipelineSource: '',
    pipeQ: '', // what was typed in the search box above Leads and Trials
    pipeSort: '', // '' is newest first
    adsLive: null,
    // Social posting queue (GET/POST /v1/social/submissions).
    socialLive: null,
    socialTab: 'upload',
    socialBrand: 'LVLUP',
    socialMedia: '',
    socialCaption: '',
    socialContext: '',
    socialFilter: 'all',
    // Segmented email recipient picker (POST /v1/audience/resolve) + basket.
    audProgram: 'all',
    audRank: 'all',
    audSchool: 'all',
    audAgeMin: '',
    audAgeMax: '',
    audQuery: '',
    audPreview: null,
    audBusy: false,
    basket: [],
    composeOpen: false,
    composeLinkOpen: false,
    composeLinkQuery: '',
    composeLinkSchool: 'all',
    composeFocusId: '',
    composeCursor: null,
    inboxView: location.hash === '#inbox' ? 'family' : ((location.hash === '#messages-history') ? 'history' : ((location.hash === '#messages-system') ? 'system' : ((location.hash === '#newsletters') ? 'newsletters' : ((location.hash === '#compose' || location.hash === '#audience' || location.hash === '#messages') ? 'compose' : 'family')))),
    // Admin / Settings console. Staff, locations, and programs can read live.
    // GymDesk-style policy tabs stay on the sample document.
    adminTab: 'staff',
    adminLive: null,
    adminSchool: 'waunakee',
    policyDrafts: {},
    // Payroll view (Financials & Billing → Payroll). Record / calc / export only —
    // never pays anyone. GET/PUT /v1/payroll/rates, GET/POST /v1/payroll/run,
    // GET /v1/payroll/run.csv. PAYROLL_ENABLED off → preview/compute, no write.
    moneyView: 'billing',
    // Transactions ledger filters (Financials → Transactions).
    txFrom: '',
    txTo: '',
    txCat: 'all',
    txMethod: 'all',
    payFrom: '',
    payTo: '',
    payLocation: 'all',
    payRateDraft: {},
    payRun: null,
    // Incident reports (on a member record). POST/GET/GET:id/PATCH /v1/incidents.
    // INCIDENTS_ENABLED off → preview/local only, writes nothing.
    incidentForm: false,
    incidentOpen: '',
    incidentsLive: {},   // GET /v1/incidents?member=UUID results, by member id
    incidentsLoaded: {}, // one-time load guard, by member id
    incidentBusy: false,
    // Self-service card-update links (on a member record). POST/GET
    // /v1/card-update-links. CARD_UPDATE_LINKS_ENABLED off → issuing a link returns
    // disabled and persists nothing; the member enters their card at the processor.
    cardLinks: {},       // GET results by member id
    cardLinksLoaded: {}, // one-time load guard, by member id
    cardLinksError: {},
    cardLinkNew: {},     // freshly issued link (token+path) by member id, for the copy UI
    cardLinkBusy: false,
    cardLinkSendBusy: false,
    cardOnFileOn: false,
    cardUpdateLinksOn: false,
    // Bulk "collect cards" campaign (cutover tool). POST /v1/card-update-links/bulk +
    // GET /v1/card-update-links/campaign. Same gate as a single link (CARD_UPDATE_LINKS_ENABLED).
    cardCampaign: null,      // campaign status counts
    cardCampaignLoaded: false,
    cardCampaignBusy: false,
    cardCampaignSchool: 'waunakee',
    // GymDesk roster import (Admin → GymDesk import). POST /v1/import/gymdesk.
    // dryRun previews; the real import is gated by GYMDESK_IMPORT_ENABLED.
    gdImportText: '',
    gdImportPreview: null,
    gdImportBusy: false,
    gdImportError: '',
    // Rank-gated content library (Admin → Content). GET/POST /v1/content.
    contentItems: null,
    contentLoaded: false,
    contentBusy: false,
    contentForm: { title: '', kind: 'video', system: 'shared', minRankIndex: 0, url: '', vimeoId: '' },
    // AI concierge "Milo" admin (Admin → Milo). GET/PUT /v1/concierge/config,
    // POST /v1/concierge/handle. Writes gated by CONCIERGE_ENABLED.
    senseiSchool: 'waunakee',
    senseiForm: null,         // loaded config form
    senseiLoaded: {},
    senseiTest: 'Hi, do you have taekwondo for a 7 year old?',
    senseiResult: null,
    senseiBusy: false,
    // Flexible payments on a member record: cards on file + installment plans.
    // GET/POST /v1/payment-methods, /v1/installment-plans. CARD_ON_FILE_ENABLED and
    // INSTALLMENTS_ENABLED both off → reads work, writes return disabled (nothing stored).
    pmLiveData: {},      // cards on file by member id
    pmPayers: {},        // the two payers of a family with split payments, by member id
    pmLoaded: {},
    payBusy: false,
    pmSheet: null,       // { memberId, kind, setAsDefault, error, accept }
    pmAccept: {},        // accept-config by member id
    planTotal: '',       // builder input: dollars
    planCount: 3,
    planCadence: 'monthly',
    // Record a cash/check payment (money taken in person). Record-only, never charges.
    mpForms: {},
    mpBusy: false,
    mpWalkinOpen: false,
    manualPaymentsOn: false,
    planPreview: null,   // last computed schedule (client-side), for display
    // Student map (People → Map). Read-only aggregation of where members live, by postal.
    // Live: GET /v1/geo/students (counts only, no addresses). Preview: synthesized from
    // the sample roster. geoHidden toggles a school off the map (client-side only).
    geoAgg: null,        // live API body
    geoLoaded: false,
    geoHidden: {},       // schoolId -> true to hide from the map
    // Conversion funnel (People → Funnel). Read-only lead → trial → member report.
    // Live: GET /v1/reports/funnel. Preview: a sample funnel on this device.
    funnelData: null,
    funnelLoaded: false,
    // Belt-testing events (People → Testing events). GET/POST /v1/testing-events + roster.
    // Writes gated by BELT_TESTING_ENABLED.
    btEvents: null,
    btLoaded: false,
    btOpen: null,        // { event, roster } of the opened event
    btSheet: false,      // touch score sheet (judge / head judge)
    btSheetModel: null,
    btPromote: false,    // Promote testers review
    btPromoteModel: null,
    btBusy: false,
    btForm: { name: '', testOn: '', school: 'waunakee' },
    // Reviews (HQ → Reviews). GET/PUT /v1/reviews/links, POST /v1/reviews/campaigns,
    // GET/PUT /v1/reviews/milestones, GET /v1/reviews/reputation.
    // REVIEW_REQUESTS_ENABLED + delivery both off → preview only, sends nothing.
    reviewsTab: 'compose',
    reviewChannel: 'email',
    reviewMessage: '',
    reviewPreview: null,
    reviewLinkDraft: {},
    milestoneDraft: {},
  };

  var scopeLib = window.LvlupSchoolHome;
  var rememberedScope = '';
  try { rememberedScope = localStorage.getItem(scopeLib ? scopeLib.STORAGE_KEY : 'lvlupStaffSchoolScope') || ''; } catch (err) { rememberedScope = ''; }
  var initialOptions = scopeLib ? scopeLib.schoolsForStaff(null) : [{ id: 'all' }];
  var initialScope = scopeLib ? scopeLib.resolveSchoolScope(rememberedScope, initialOptions) : (rememberedScope || 'all');
  // A link to one school: ?school=verona in the address, before the #page. It wins over the school this device
  // remembers and the one saved for the login, so a coworker opens the same school. See settleScope and stampSchool.
  ui.schoolLink = '';
  if (liveDesk()) {
    var linkedTo = '';
    try { linkedTo = new URLSearchParams(location.search).get('school') || ''; } catch (err) { linkedTo = ''; }
    if (initialOptions.some(function (row) { return row.id === linkedTo; })) { ui.schoolLink = linkedTo; initialScope = linkedTo; }
  }
  store.schoolScope = initialScope || 'all';
  ui.listScope = store.schoolScope;
  ui.growthScope = store.schoolScope;
  if (store.schoolScope !== 'all') store.staffSchool = store.schoolScope;
  if (store.schoolScope && store.schoolScope !== 'all') {
    ui.rosterSchool = store.schoolScope;
    ui.campSchool = store.schoolScope;
  }
  // LVLUP, Go Ninja, or both. Off until the server says this login has sides. See ui/HOOKS-side.md.
  if (liveDesk() && window.CrmSide) window.CrmSide.use({
    ui: ui, store: function () { return store; }, signedIn: liveSignedIn, render: function () { ui.holdScroll = true; render(); },
    open: goPage, moved: sideMoved, retry: pullLiveDesk, pick: function (id) { applyScope(id, false); },
    link: function (hash) { go(hash, false); },
    steps: true, // the browser's Back on the Go Ninja side. Both and the LVLUP side have syncAddress() below. See sideSteps()
  });
  var SETTINGS_HASH = {
    '#settings-tax': 'tax',
    '#settings-bookings': 'bookings',
    '#settings-membership': 'membership',
    '#settings-attendance': 'attendance',
    '#settings-billing': 'billing',
    '#settings-leads': 'leads',
    '#settings-absence': 'absence',
    '#settings-shop': 'shop',
    '#settings-email': 'email',
  };
  var PEOPLE_HASH = { '#map': 'map', '#funnel': 'funnel', '#testing': 'belttest', '#first-classes': 'first-classes', '#lead-duplicates': 'lead-duplicates' };
  /** The live desk opens only pages that run on real records. ui/live-pages.js holds the list. */
  function pageReady(kind, id) { return !window.CrmLivePages || window.CrmLivePages.ready(kind, id); }
  function openSettingsHash(hash) {
    if (hash !== '#settings' && !SETTINGS_HASH[hash]) return false;
    ui.tab = 'people';
    ui.peopleView = 'settings';
    ui.profileScreen = '';
    ui.drawer = '';
    if (SETTINGS_HASH[hash]) ui.adminTab = SETTINGS_HASH[hash];
    if (settingsDesk()) settingsDesk().open(ui, SETTINGS_HASH[hash]);
    return true;
  }

  /** Every stage of the pipeline has its own address, so Back returns to the stage that was open. */
  function stageHash(stage) { return stage === 'active' || stage === 'hold' || stage === 'canceled' ? '#pipeline/' + stage : stage === 'trials' ? '#trials' : '#leads'; }
  /** The stage an address names, or ''. "#pipeline" is an old link, and has always opened on Leads. */
  function stageOf(hash) { return hash === '#pipeline' ? 'leads' : ['leads', 'trials', 'active', 'hold', 'canceled'].filter(function (stage) { return stageHash(stage) === hash; })[0] || ''; }
  if (stageOf(location.hash)) {
    ui.tab = 'people';
    ui.peopleView = 'pipeline';
    ui.pipelineBucket = stageOf(location.hash);
  }
  if (location.hash === '#camp' || location.hash === '#academy' || location.hash === '#members' || location.hash === '#legacy' || location.hash === '#cancels' || location.hash === '#ads') {
    ui.tab = 'people';
    ui.peopleView = location.hash.slice(1);
  }
  if (location.hash.indexOf('#members/') === 0) { ui.tab = 'people'; ui.peopleView = 'members'; }
  openSettingsHash(location.hash);
  if (PEOPLE_HASH[location.hash]) { ui.tab = 'people'; ui.peopleView = PEOPLE_HASH[location.hash]; }
  if (location.hash === '#signin') { ui.signOpen = true; ui.tab = 'today'; }
  if (location.hash === '#waivers') ui.tab = 'waivers';
  if (location.hash === '#memberships' && membershipsDesk()) ui.tab = 'memberships';
  if (location.hash === '#lobby') {
    ui.tab = 'today';
    ui.todayView = 'desk';
  }

  var startParams = new URLSearchParams(location.search);
  if (startParams.get('tab') === 'schedule' || location.hash === '#schedule') ui.tab = 'schedule';
  if (startParams.get('tab') === 'events' || location.hash === '#events') ui.tab = 'events';
  if (startParams.get('tab') === 'private-lessons' || location.hash === '#private-lessons') ui.tab = 'private-lessons';
  if (startParams.get('view') === 'week' || startParams.get('view') === 'day' || startParams.get('view') === 'month') ui.view = startParams.get('view');
  if (!liveDesk() && startParams.get('manager') === '1' && window.CrmScheduler) {
    ui.tab = 'schedule';
    ui.schedOpen = 'new';
    ui.schedDraft = {
      title: 'Sparring',
      locationId: store.staffSchool || 'waunakee',
      programCode: 'songahm',
      programs: ['songahm'],
      planIds: [],
      access: 'program',
      weekdays: [1, 3],
      startLocal: '17:30',
      durationMin: 45,
      startsOn: store.today,
      endsOn: '',
      room: 'Mat B',
      instructors: ['Alex Sample'],
      capacity: 18,
      waitlistSize: 4,
      ageMin: 8,
      ageMax: '',
      rankRange: 'All color belts',
      creditWeight: 1,
      feeMode: 'free',
      priceCents: 0,
      dropInCents: 2500,
      bookOpenHours: 168,
      bookCloseMin: 0,
      cancelCutoffMin: 120,
      kind: 'class',
      scope: 'future',
    };
  }
  if (!liveDesk() && startParams.get('demo') === 'gate' && window.CrmScheduler) {
    ui.tab = 'schedule';
    ui.view = 'day';
    var gateRows = rules.classesForWeek(rules.mondayOf(store.today));
    var gateHit = gateRows.filter(function (cls) { return cls.title === 'Fitboxing' && cls.date === store.today; })[0];
    if (gateHit) ui.classOpen = gateHit.id;
  }
  if (location.hash === '#shift' || location.hash === '#tasks' || startParams.get('tab') === 'shift') ui.tab = 'shift';
    if (location.hash === '#inbox' || location.hash === '#messages' || location.hash === '#compose' || location.hash === '#audience' || location.hash === '#messages-history' || location.hash === '#messages-system' || location.hash === '#newsletters') {
    ui.tab = 'inbox';
    if (location.hash === '#inbox') ui.inboxView = 'family';
    else if (location.hash === '#messages-history') ui.inboxView = 'history';
    else if (location.hash === '#messages-system') ui.inboxView = 'system';
    else if (location.hash === '#newsletters') ui.inboxView = 'newsletters';
    else ui.inboxView = 'compose';
  }
  if (location.hash === '#referrals') ui.tab = 'referrals';
  if (location.hash === '#prices') ui.tab = 'prices';
  if (location.hash === '#badges') ui.tab = 'badges';
  if (location.hash === '#lifelinks') ui.tab = 'lifelinks';
  if (location.hash === '#radar' || location.hash === '#retention') ui.tab = 'radar';
  if (location.hash === '#family-requests') ui.tab = 'family-requests';
  if (location.hash === '#families-to-group') ui.tab = 'family-groups';
  if (location.hash === '#billing' || location.hash === '#money' || location.hash === '#transactions' || location.hash === '#transactions-refund') {
    ui.tab = 'money';
    if (location.hash === '#transactions' || location.hash === '#transactions-refund') ui.moneyView = 'transactions';
  }
  if (location.hash === '#billing-run') {
    ui.tab = 'money';
    ui.moneyView = 'run';
  }
  if (location.hash === '#sales-tax') { ui.tab = 'money'; ui.moneyView = 'tax'; }
  if (location.hash === '#doing') { ui.tab = 'money'; ui.moneyView = 'doing'; }
  if (window.CrmPosDesk && window.CrmPosDesk.ownsHash(location.hash)) {
    window.CrmPosDesk.openHash(location.hash);
    ui.tab = 'pos';
  } else if (window.CrmFloorDesk && window.CrmFloorDesk.ownsHash(location.hash)) {
    window.CrmFloorDesk.openHash(location.hash);
    ui.tab = 'floor';
  }
  if (window.CrmPulse && window.CrmPulse.ownsHash(location.hash)) {
    window.CrmPulse.openHash(location.hash);
    ui.tab = 'pulse';
  }
  if (startParams.get('filter') === 'portal' || startParams.get('filter') === 'cross-brand') ui.eventFilter = 'portal';
  if (startParams.get('parties') === 'list') ui.partyScreen = 'list';
  // A saved link to the party board, or a party payment this tab sent that has no answer yet.
  if (liveDesk() && window.CrmPartyDesk && (location.hash === '#parties' || window.CrmPartyDesk.pending())) { ui.tab = 'today'; ui.partyScreen = 'list'; }
  else openNinjaHash(location.hash);
  if (shiftDesk() && shiftDesk().owns(location.hash.slice(1))) ui.tab = location.hash.slice(1);
  if (liveDesk() && location.hash === '#staff') ui.tab = 'staff';
  if (startParams.get('event')) openEventEditor(startParams.get('event'), true);
  if (ui.eventEditor || ui.eventFilter === 'portal' || startParams.get('pane') === 'events') ui.tab = 'events';

  var TABS = [
    ['today', 'Today', 'home', 'Today', 'desk'],
    ['schedule', 'Schedule', 'schedule', 'Schedule', 'desk'],
    ['shift', 'My Shift', 'clock', 'Shift', 'desk'],
    ['pulse', 'Class feedback', 'pulse', 'Feedback', 'desk'],
    ['people', 'Members', 'users', 'Members', 'people'],
    // Under People, after Members and Leads (the Leads button is drawn right after Members).
    ['radar', 'Retention Radar', 'radar', 'Radar', 'people'],
    ['family-requests', 'Family requests', 'requests', 'Requests', 'people'],
    ['family-groups', 'Family groups', 'families', 'Families', 'people'],
    // Only while family referral links are on.
    ['referrals', 'Referrals', 'referrals', 'Referrals', 'people'],
    ['memberships', 'Memberships', 'plans', 'Plans', 'people'],
    // Only while the switch price_sheet is on.
    ['prices', 'Price sheet', 'tag', 'Prices', 'people'],
    // Only while the switch achievements is on.
    ['badges', 'Badges', 'star', 'Badges', 'people'],
    // Only while the switch lifelinks is on.
    ['lifelinks', 'LifeLinks', 'link', 'LifeLinks', 'people'],
    ['events', 'Events', 'events', 'Events', 'people'],
    ['private-lessons', 'Private Lessons', 'lessons', 'Lessons', 'people'],
    ['inbox', 'Messages', 'message', 'Messages', 'people'],
    ['pos', 'Pro Shop', 'bag', 'Shop', 'shop'],
    ['floor', 'Door desk', 'door', 'Door', 'shop'],
    ['money', 'Billing', 'billing', 'Billing', 'shop'],
  ].filter(function (tab) { return pageReady('tab', tab[0]) && (tab[0] !== 'memberships' || membershipsDesk()); });
  var BOTTOM = ['today', 'people', 'schedule', 'events'];
  /* ---- The menu: a few rows that are always there, and three groups that open ----
   * One table for the side menu of a computer, both menus of an iPad, and More on a phone. A row is a tab of TABS,
   * or one of the other ids that menuItem() knows. A row this login may not open is left out, and a group with no
   * row is not drawn. `shift` and `pulse` are pages of the sample studio only. */
  var MENU_TOP = ['today', 'schedule', 'inbox', 'staff', 'shift'];
  var MENU_GROUPS = [
    ['people', 'People', 'users', ['people', 'leads', 'legacy', 'family-groups', 'family-requests', 'referrals', 'badges', 'lifelinks', 'radar', 'waivers']],
    ['programs', 'Events', 'star', ['events', 'parties', 'private-lessons', 'pulse']],
    ['money', 'Money', 'card', ['memberships', 'prices', 'pos', 'floor', 'money', 'doing']],
  ];
  /** Which groups this browser left open. Kept on the device, so it is the same after a reload. */
  var MENU_KEY = 'lvlupStaffMenuGroups';
  var menuSaved = (function () {
    try { var row = JSON.parse(localStorage.getItem(MENU_KEY) || '{}'); return row && typeof row === 'object' && !Array.isArray(row) ? row : {}; } catch (err) { return {}; }
  })();
  /** The page the menu is on: its rows, its group, and whether somebody closed that group while on it. */
  var menuNow = { at: '', group: '', shut: false };

  function save() { uiLib.save(store); }
  function toast(tone, text) {
    var mine = ui.toast = { tone: tone, text: text };
    render();
    if (tone === 'bad') return;
    // Good news closes by itself. It leaves the page alone, so nothing typed is lost.
    setTimeout(function () {
      if (ui.toast !== mine) return;
      ui.toast = null;
      var node = document.querySelector('.toast');
      if (node && node.remove) node.remove();
    }, 6000);
  }

  var MONEY_KEYS = ['revenue', 'billing', 'payroll', 'reports', 'pos'];
  /** Payments can be off at one of a person's schools. "All schools" shows the ones where they are on. */
  function moneyAt(school) {
    return !ui.moneySchools || (school === 'all' ? ui.moneySchools.length > 0 : ui.moneySchools.indexOf(school) >= 0);
  }
  /** Only an owner records cash and paper checks. The server holds the rule. */
  function mayCash() { return !liveDesk() || ui.mayCash === true; }
  /** A manager or an owner cancels a class or closes a day. */
  function mayCancelClass() { return !liveDesk() || ui.mayCancelClass === true; }

  /** What this login may use, from the switches the server sent. The server checks each one again. */
  function can(key, school) {
    if (!liveDesk()) return true;
    if (MONEY_KEYS.indexOf(key) >= 0 && !moneyAt(school || store.schoolScope || 'all')) return false;
    // The server refuses money pages to an instructor login that has no switches.
    if (!ui.access) return !(ui.actorCoach && (key === 'pos' || key === 'billing' || key === 'revenue'));
    return ui.access[key] === true;
  }
  function tabAllowed(id) {
    if (id === 'pos') return can('pos');
    if (id === 'money') return can('billing') || can('revenue');
    if (id === 'memberships') return ui.mayEnroll !== false;
    // Only while the switches for family accounts are on.
    if (id === 'family-requests') return !!window.CrmFamilyRequests && window.CrmFamilyRequests.on();
    // Only while its switch is on, and only for an owner or a school lead.
    if (id === 'family-groups') return !!window.CrmFamilyGroups && window.CrmFamilyGroups.on();
    if (id === 'referrals') return !!window.CrmReferrals && window.CrmReferrals.on();
    if (id === 'prices') return priceSheetOn();
    if (id === 'badges') return badgesOn();
    if (id === 'lifelinks') return lifeLinksOn();
    if (shiftDesk() && shiftDesk().owns(id)) return shiftOn();
    return true;
  }
  function myTabs() { return TABS.filter(function (tab) { return tabAllowed(tab[0]); }); }
  /** A lead, operations, or an admin publishes events. */
  function canPublish() { return can('events') && ui.mayPublish !== false; }
  function noAccessHtml(id) {
    // A saved link opens before the switch is known, and also when it is off. The page says which.
    if (id === 'family-groups' && window.CrmFamilyGroups) return window.CrmFamilyGroups.page(familyGroupsCtx());
    if (id === 'family-requests' && window.CrmFamilyRequests) return window.CrmFamilyRequests.page(familyCtx());
    if (shiftDesk() && shiftDesk().owns(id)) return '<h1>' + shiftDesk().TITLES[id] + '</h1><p class="quiet" role="status">Loading.</p>';
    if (id !== 'memberships' && ui.moneySchools && ui.moneySchools.length && !moneyAt(store.schoolScope || 'all')) {
      return '<h1>' + (id === 'pos' ? 'Pro Shop' : 'Billing') + '</h1><div class="note" role="note">Payments at ' + esc(uiLib.school(store.schoolScope).name) + ' are not on your login. Pick ' + esc(ui.moneySchools.map(function (row) { return uiLib.school(row).name; }).join(' or ')) + ' at the top. An owner can change this in Settings, Staff access.</div>';
    }
    if (id === 'referrals' && window.CrmReferrals) return window.CrmReferrals.page();
    if (id === 'badges') return '<h1>Badges</h1><p class="quiet" role="status">' + (window.CrmTools && window.CrmTools.known() ? 'Badges are not turned on.' : 'Loading.') + '</p>';
    if (id === 'lifelinks') return '<h1>LifeLinks</h1><p class="quiet" role="status">' + (window.CrmTools && window.CrmTools.known() ? 'LifeLinks are not turned on.' : 'Loading.') + '</p>';
    if (id === 'prices') return '<h1>Price sheet</h1><p class="quiet" role="status">' + (window.CrmTools && window.CrmTools.known() ? 'The price sheet is not turned on.' : 'Loading.') + '</p>';
    if (id === 'memberships') return '<h1>Memberships</h1><div class="note" role="note">Your login does not enroll students, so it cannot open this page.</div>';
    return '<h1>' + (id === 'pos' ? 'Pro Shop' : 'Billing') + '</h1><div class="note" role="note">Your login cannot use ' + (id === 'pos' ? 'the shop' : 'billing') + '. An owner can turn it on in Settings, Staff access.</div>';
  }
  /** The school a new class, event, or clock-in starts on. Always one this login has, also before anybody picked one. */
  function schoolId() {
    var id = store.staffSchool || 'waunakee';
    var allowed = ui.allowedSchools;
    return liveDesk() && allowed && allowed.length && allowed.indexOf(id) < 0 ? allowed[0] : id;
  }

  function schoolOptions() {
    var lib = window.LvlupSchoolHome;
    var allowed = ui.allowedSchools;
    if (lib) return window.CrmSide ? window.CrmSide.schools(lib.schoolsForStaff(allowed)) : lib.schoolsForStaff(allowed);
    var rows = [{ id: 'all', name: 'All Schools' }].concat(previewSchools().map(function (row) {
      return { id: row.id, name: row.name };
    }));
    if (allowed && allowed.length) {
      rows = rows.filter(function (row) {
        return row.id === 'all' ? allowed.length > 1 : allowed.indexOf(row.id) >= 0;
      });
    }
    return rows;
  }

  function currentScope() {
    if (sideNow() !== 'both') return (store.schoolScope = window.CrmSide.scope());
    var options = schoolOptions();
    var lib = window.LvlupSchoolHome;
    // This page's own school. What another tab picked is only read when a page opens.
    var stored = store.schoolScope || '';
    var id = lib ? lib.resolveSchoolScope(stored, options) : (options.some(function (row) { return row.id === stored; }) ? stored : (options[0] && options[0].id));
    store.schoolScope = id || '';
    return store.schoolScope;
  }

  function inView(locationId) {
    if (!locationId) return true;
    if (window.CrmSide && !window.CrmSide.holds(locationId)) return false;
    var allowed = ui.allowedSchools;
    if (allowed && allowed.length && allowed.indexOf(locationId) < 0) return false;
    var scope = store.schoolScope || 'all';
    return scope === 'all' || scope === locationId;
  }

  // No end date. Tasks, the staff schedule, time off and inventory still live in the classic
  // dashboard, so the link stays until those pages have moved into the CRM.
  function classicDashLink() {
    return '<a class="classic-dash" href="/classic.html#home">Classic dashboard</a>';
  }

  /**
   * Under the sign-in card. staff.lvlupma.com used to show the dashboard's own sign-in with a
   * link to the clock, and a kiosk or a home screen icon may still open the bare address. So a
   * person who is not signed in to the CRM can always reach the PIN clock from here. The clock
   * link and the dashboard link have no end date.
   */
  function signedOutWays() {
    return '<p class="signin-ways"><a href="/classic.html#clock">Clock in or out</a>' +
      (classicDashLink() ? '<a href="/classic.html">Classic dashboard</a>' : '') + '</p>';
  }

  /** The live settings desk, or null in the preview studio. */
  function settingsDesk() { return uiLib.dataMode() === 'live' ? window.CrmSettingsDesk || null : null; }
  /** What each school sells. It runs on real prices, so the preview studio does not have it. */
  function membershipsDesk() { return liveDesk() && settingsDesk() ? window.CrmMembershipsDesk || null : null; }
  function settingsCtx() {
    return {
      ui: ui, esc: esc, api: uiLib.api, render: render, toast: toast, when: histWhen,
      schools: schoolOptions(), scope: currentScope(), signedIn: liveSignedIn(), pickSchool: applyScope, importHtml: isAdminStaff() ? adminImportTab : null,
      school: function (id) { return uiLib.school(id).name; }, ninja: sideNow() === 'goninja',
      owner: !liveDesk() || ui.actorOwner === true,
    };
  }
  /** Hides the way in for a login without the Settings right. The server checks it again. */
  function canOpenSettings() { return settingsDesk() ? ui.settingsRight === true : isAdminStaff(); }

  function schoolBar() {
    var options = schoolOptions();
    var current = currentScope();
    if (!options.length) return '<div class="school-bar"><p>No school is assigned to this login.</p></div>';
    var classic = classicDashLink();
    var gear = canOpenSettings()
      ? '<button type="button" class="school-gear" data-act="people-view" data-view="settings" aria-label="Settings" title="Settings">' +
        '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"></path></svg><span>Settings</span></button>'
      : '';
    return '<div class="school-bar"><label for="school-scope"><span class="bar-word">School</span><select id="school-scope">' + options.map(function (row) {
      return '<option value="' + esc(row.id) + '"' + (row.id === current ? ' selected' : '') + '>' + esc(row.name) + '</option>';
    }).join('') + '</select></label>' +
      '<button type="button" class="cmd-launch" data-act="cmd-open" aria-keyshortcuts="/ Control+K Meta+K"><svg class="ico find-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"></circle><path d="M20 20l-4-4"></path></svg><span class="find-long">Find a student or a page</span><span class="find-short" aria-hidden="true">Find</span><kbd>/</kbd></button>' +
      classic + composeHeaderBtn() + gear +
      // A phone has one row: the school, Find, and this. The dashboard link, Settings and New message are in the menu.
      (liveDesk() ? '<button type="button" class="bar-menu" data-act="more" aria-label="Menu" aria-expanded="' + (ui.moreOpen ? 'true' : 'false') + '"><svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16"></path></svg></button>' : '') + '</div>';
  }

  function mq(query) {
    return !!(window.matchMedia && window.matchMedia(query).matches);
  }
  function isIpad() { return mq('(min-width: 768px) and (max-width: 1180px)'); }
  function isIpadPortrait() { return mq('(min-width: 768px) and (max-width: 1023px)'); }
  function isIpadLandscape() { return mq('(min-width: 1024px) and (max-width: 1180px)'); }
  function railIsExpanded() {
    if (!isIpad()) return true;
    if (isIpadPortrait()) return !!ui.railExpanded;
    return !ui.railCollapsed;
  }

  /* ---- Staff: one row in every menu for the time clock and the staff schedule ----
   * Payroll reads the hours from the dashboard time clock, so the clock still opens there, in its own tab. While
   * the CRM's own shift pages are off, the schedule opens the scheduler of the classic dashboard. While they are
   * on (ui/shift-desk.js), My schedule, Time off, Staff schedule and Hours are the tabs of this page. */
  function staffWays() {
    var on = shiftOn();
    var ways = [{ id: 'clock', title: 'Clock in or out', hint: 'Opens the time clock in a new tab.', icon: 'clock', href: on ? shiftDesk().CLOCK : window.CrmLivePages.clockUrl }];
    if (!on) return ways.concat([{ id: 'schedule', title: 'Staff schedule', hint: 'Who works when. Opens the staff scheduler in a new tab.', icon: 'calendar', href: window.CrmLivePages.scheduleUrl }]);
    return ways.concat(shiftDesk().finds().map(function (row) { return { id: row.tab, title: row.title, hint: row.hint + '.', icon: shiftDesk().ICONS[row.tab], tab: row.tab }; }));
  }
  /** The row of the menus. `cls` is railbtn or big. `short` is the narrow menu of an iPad: an icon and one word. */
  function staffRow(cls, short) {
    var one = menuItem('staff');
    return one ? menuRowHtml(one, cls === 'big' ? 'big' : short ? 'short' : 'full') : '';
  }
  /** The tabs above a shift page, so the clock and the other shift pages are one press away. */
  function staffTabs() {
    return '<nav class="staff-ways-tabs" aria-label="Staff">' + staffWays().map(function (way) {
      if (way.href) return '<a class="chip" href="' + esc(way.href) + '" target="_blank" rel="noopener">' + esc(way.title) + '</a>';
      var on = ui.tab === way.tab;
      return '<button type="button" class="chip' + (on ? ' on' : '') + '" data-act="tab" data-tab="' + way.tab + '"' + (on ? ' aria-current="page"' : '') + '>' + esc(way.title) + '</button>';
    }).join('') + '</nav>';
  }
  function staffPage() {
    return '<h1>Staff</h1><p class="lede">The time clock and the staff schedule.</p><div class="staff-ways">' + staffWays().map(function (way) {
      var words = '<span class="staff-way-ico">' + uiLib.icon(way.icon) + '</span><span class="staff-way-words"><strong>' + esc(way.title) + '</strong><span>' + esc(way.hint) + '</span></span>';
      return way.href ? '<a class="staff-way" href="' + esc(way.href) + '" target="_blank" rel="noopener">' + words + '</a>'
        : '<button type="button" class="staff-way" data-act="tab" data-tab="' + way.tab + '">' + words + '</button>';
    }).join('') + '</div>';
  }

  /** Find's row for the scheduler of the classic dashboard, while the CRM's own shift pages are off. */
  function scheduleFinds() {
    return liveDesk() && !shiftOn() ? [{ kind: 'staffsched', title: 'Staff schedule', hint: 'Opens the staff scheduler', words: 'shifts work hours time off' }] : [];
  }

  /** One row of the menu, or null when this login does not have it. `more`: only in More on a phone, as before. */
  function menuItem(id) {
    if (id === 'staff') {
      if (!liveDesk()) return null;
      return { id: id, title: 'Staff', short: 'Staff', icon: 'clock', attrs: ' data-act="tab" data-tab="staff"', on: ui.tab === 'staff' || (!!shiftDesk() && shiftDesk().owns(ui.tab)) };
    }
    if (id === 'leads') {
      askPipelineCount();
      return { id: id, title: 'Leads', short: 'Leads', icon: 'leads', attrs: ' data-act="member-stage" data-stage="leads"', count: pipelineCounts().leads,
        on: ui.tab === 'people' && ui.peopleView === 'pipeline' && (ui.pipelineBucket || 'leads') === 'leads' };
    }
    if (id === 'legacy') {
      if (!pageReady('people', 'legacy')) return null;
      return { id: id, more: true, title: 'Legacy roster', short: 'Legacy', icon: 'star', attrs: ' data-act="people-view" data-view="legacy"', on: ui.tab === 'people' && ui.peopleView === 'legacy' };
    }
    if (id === 'waivers') return { id: id, more: true, title: liveDesk() ? 'Waivers' : 'Waiver rules', short: 'Waivers', icon: 'check', attrs: ' data-act="tab" data-tab="waivers"', on: ui.tab === 'waivers' };
    if (id === 'parties') {
      if (!partyMenu('railbtn')) return null;
      return { id: id, title: 'Go Ninja Parties', short: 'Parties', icon: 'cake', attrs: ' data-act="party-list"', on: !!ui.partyScreen && ui.tab === 'today' };
    }
    if (id === 'doing') {
      if (!seesDoing()) return null;
      return { id: id, title: 'How we are doing', short: 'Numbers', icon: 'chart', attrs: ' data-act="cmd-go" data-kind="page" data-tab="money" data-hash="#doing" data-money="doing"', on: ui.tab === 'money' && moneyViewNow() === 'doing' };
    }
    var tab = myTabs().filter(function (row) { return row[0] === id; })[0];
    if (!tab) return null;
    var title = id === 'schedule' ? 'Class schedule' : id === 'events' ? 'LVLUP Events' : tab[1];
    var short = tab[3];
    if (id === 'floor') {
      var floorHash = String(location.hash || '');
      if (!liveDesk() && (floorHash === '#card-rescue' || floorHash === '#rescue')) { title = 'Card rescue'; short = 'Rescue'; }
      else if (/^#(failed-payments|dunning|card-rescue|rescue)$/.test(floorHash)) { title = 'Payments to fix'; short = 'To fix'; }
    }
    // The row is only here while LifeLinks are on. Asked once for the school on screen, so the row has its count.
    if (id === 'lifelinks') window.CrmLifeLinks.pull(priceCtx());
    return {
      id: id, title: title, short: short, icon: tab[2], attrs: ' data-act="tab" data-tab="' + id + '"',
      on: ui.tab === id && !(ui.partyScreen && id === 'today' && partyMenu('railbtn')),
      count: id === 'family-requests' ? window.CrmFamilyRequests.count() : id === 'lifelinks' ? window.CrmLifeLinks.count() : id === 'inbox' && center() ? center().badge(ui) : 0,
    };
  }
  /** `mode`: full is a wide side-menu row, short the narrow strip of an iPad, big a row of More on a phone.
   * A wide row keeps its icon clear and has the count on the right. The narrow strip has the count on the icon. */
  function menuRowHtml(item, mode, inGroup) {
    var count = countBadge(item.count);
    var here = item.on ? ' aria-current="page"' : '';
    if (mode === 'big') return '<button type="button" class="big' + (inGroup ? ' menu-in' : '') + (item.on ? ' primary' : '') + '"' + item.attrs + here + '>' + esc(item.title) + count + '</button>';
    var onIcon = mode === 'short';
    return '<button type="button" class="railbtn' + (inGroup ? ' rail-in' : '') + (item.on ? ' on' : '') + '"' + item.attrs + here + '>' +
      '<span class="nav-ico">' + uiLib.icon(item.icon) + (onIcon ? count : '') + '</span><span>' + esc(onIcon ? item.short : item.title) + '</span>' + (onIcon ? '' : count) + '</button>';
  }
  function menuRows(ids, mode) {
    return ids.map(menuItem).filter(function (item) { return item && (mode === 'big' || !item.more); });
  }
  /** Before the menus are drawn: a new page opens its own group again, also one that was closed on the last page. */
  function menuSettle() {
    var at = '';
    var group = '';
    MENU_GROUPS.forEach(function (row) {
      menuRows(row[3], 'big').forEach(function (item) { if (item.on) { at += item.id + ' '; group = group || row[0]; } });
    });
    if (at !== menuNow.at) menuNow = { at: at, group: group, shut: false };
  }
  function menuGroupOpen(id) { return id === menuNow.group ? !menuNow.shut : menuSaved[id] === true; }
  function menuGroupToggle(id) {
    var open = menuGroupOpen(id);
    if (id === menuNow.group) menuNow.shut = open;
    menuSaved[id] = !open;
    try { localStorage.setItem(MENU_KEY, JSON.stringify(menuSaved)); } catch (err) { /* private mode */ }
  }
  /** A group: its heading, and its rows while it is open. Closed, the heading carries the sum of the counts inside. */
  function menuGroupHtml(row, mode) {
    var items = menuRows(row[3], mode);
    if (!items.length) return '';
    var open = menuGroupOpen(row[0]);
    var sum = countBadge(open ? 0 : items.reduce(function (n, item) { return n + (Number(item.count) || 0); }, 0));
    var holds = !open && items.some(function (item) { return item.on; });
    var where = mode === 'big' ? 'more' : 'rail';
    var id = 'menu-' + where + '-' + row[0];
    var attrs = ' id="' + id + '" data-act="menu-group" data-group="' + row[0] + '" aria-expanded="' + open + '"' + (open ? ' aria-controls="' + id + '-rows"' : '');
    var arrow = '<svg class="ico menu-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>';
    var onIcon = mode === 'short';
    var head = mode === 'big'
      ? '<button type="button" class="big menu-group' + (holds ? ' has-on' : '') + '"' + attrs + '><span>' + esc(row[1]) + '</span>' + sum + arrow + '</button>'
      : '<button type="button" class="railbtn rail-group' + (holds ? ' has-on' : '') + '"' + attrs + '><span class="nav-ico">' + uiLib.icon(row[2]) + (onIcon ? sum : '') + '</span><span>' + esc(row[1]) + '</span>' + (onIcon ? '' : sum) + arrow + '</button>';
    if (!open) return head;
    return head + '<div class="' + (mode === 'big' ? 'menu-rows' : 'rail-rows') + '" id="' + id + '-rows" role="group" aria-label="' + esc(row[1]) + '">' +
      items.map(function (item) { return menuRowHtml(item, mode, true); }).join('') + '</div>';
  }
  /** The whole menu. `skip`: rows that are already somewhere else on the screen (the bar at the bottom of a phone). */
  function menuHtml(mode, skip) {
    menuSettle();
    return menuRows(MENU_TOP, mode).filter(function (item) { return !skip || skip.indexOf(item.id) < 0; }).map(function (item) { return menuRowHtml(item, mode); }).join('') +
      MENU_GROUPS.map(function (row) { return menuGroupHtml(row, mode); }).join('');
  }

  function railNav() {
    var own = sideMenu('rail');
    if (own != null) return own;
    return menuHtml('full');
  }

  /** An iPad held upright has a narrow strip of icons until it is opened wide. The rows and groups are the same. */
  function ipadRailNav() {
    var own = sideMenu('ipad');
    if (own != null) return own;
    return menuHtml(railIsExpanded() ? 'full' : 'short');
  }

  function railToggle() {
    if (!isIpad()) return '';
    var expanded = railIsExpanded();
    var label = expanded ? 'Collapse' : 'Expand';
    return '<button type="button" class="rail-toggle" data-act="rail-toggle" aria-expanded="' + (expanded ? 'true' : 'false') + '" aria-label="' + label + ' navigation">' +
      uiLib.icon(expanded ? 'x' : 'grid') + '<span>' + label + '</span></button>';
  }

  function staffRail() {
    var go = String(schoolId()).indexOf('goninja') === 0 ? uiLib.logo('go') : '';
    var expanded = railIsExpanded();
    var collapsed = isIpadLandscape() && ui.railCollapsed;
    return '<nav class="rail' + (expanded && isIpadPortrait() ? ' is-expanded' : '') + (collapsed ? ' is-collapsed' : '') + '" aria-label="Front desk">' +
      (sideSwitch('rail') || '<div class="rail-logo"><span class="rail-wordmark" role="img" aria-label="LVLUP Martial Arts"></span>' + go + '</div>') +
      railToggle() +
      (isIpad() ? ipadRailNav() : railNav()) +
      '</nav>';
  }

  /**
   * Runs once the login has said which schools it has. A school from a link, or one this device remembered for
   * another login, that this login cannot open gives way to the school the login opens on: the saved one, else its
   * first. Nothing is said about it. The lists that were asked for the wrong school are asked again.
   */
  function settleScope() {
    if (!liveDesk()) return;
    var link = ui.schoolLink;
    if (sideNow() !== 'both') {
      // On a side the location is the device's own. A link to one location goes there, on whichever side it is.
      ui.schoolLink = '';
      var mine = !ui.allowedSchools || ui.allowedSchools.indexOf(link) >= 0;
      if (link && link !== 'all' && mine && !window.CrmSide.waiting() && window.CrmSide.scope() !== link) {
        window.CrmSide.to(link);
        sideMoved(true);
      }
      return;
    }
    var was = store.schoolScope || 'all';
    var options = schoolOptions();
    if (!options.length || options.some(function (row) { return row.id === was; })) return;
    ui.schoolLink = '';
    // "All" for a login with one school is that school, and the answers are the same. Nothing is asked again.
    if (was === 'all') return;
    var home = options.some(function (row) { return row.id === ui.savedHome; }) ? ui.savedHome : options[0].id;
    applyScope(home, true);
  }

  /**
   * Keeps the chosen school in the address, as ?school=verona before the #page, so the address can be sent to a
   * coworker and a reload opens the same school. Only the query changes: the #page, and the step Back goes to, stay.
   * After Back the address is written again with the school that is chosen now, because a picked school stays picked.
   */
  function stampSchool() {
    if (!liveDesk() || !liveSignedIn() || !ui.schoolsKnown || !window.history || !history.replaceState) return;
    if (sideNow() !== 'both' && window.CrmSide.waiting()) return;
    var scope = sideNow() === 'both' ? store.schoolScope || 'all' : window.CrmSide.scope();
    if (!scope) return;
    try {
      var params = new URLSearchParams(location.search);
      if (params.get('school') === scope) return;
      params.set('school', scope);
      history.replaceState(history.state, '', '?' + params.toString() + (location.hash || ''));
    } catch (err) { /* file preview */ }
  }

  function applyScope(id, fromServer) {
    var options = schoolOptions();
    var lib = window.LvlupSchoolHome;
    var next = lib ? lib.resolveSchoolScope(id, options) : id;
    if (!next) return;
    if (sideNow() !== 'both') { // On a side the choice stays on this device, and the server's home school waits for Both.
      if (!fromServer) { window.CrmSide.pick(next); sideMoved(); }
      render();
      return;
    }
    if (!fromServer) { ui.schoolPicked = true; ui.schoolLink = ''; }
    store.schoolScope = next;
    try { localStorage.setItem('lvlupStaffSchoolScope', next); } catch (err) { /* private mode */ }
    if (next !== 'all') store.staffSchool = next;
    ui.listScope = next;
    ui.growthScope = next;
    ui.pipelineLive = null;
    ui.pipelineCountAsked = false;
    save();
    if (!fromServer && uiLib.dataMode() === 'live' && uiLib.token()) {
      uiLib.api('/v1/me/prefs', { method: 'PATCH', body: { home_school: next } });
    }
    if (uiLib.dataMode() === 'live' && !liveDesk()) pullTuition();
    if (center() && ui.tab === 'inbox') center().reload(centerCtx());
    if (liveDesk()) {
      ui.sessionsLiveLoaded = false;
      ui.liveSessions = null;
      ui.liveSessionsError = '';
      ui.crmToday = null;
      ui.crmTodayError = '';
      // The hold and cancel lists are every school this login can see. A school pick filters them on the page.
      if (ui.cancelsError) { ui.cancelQueueAsked = false; ui.cancelUpcomingAsked = false; ui.cancelsError = ''; }
      // These are the last school's numbers too.
      ui.crmVitals = null;
      ui.liveLeads = null;
      ui.liveLeadsTotal = 0;
      ui.hqLive = null;
      ui.homeRosters = {};
      pullForSchool(!fromServer);
    }
    render();
  }

  /** `leadsBeside`: Leads has a button of its own next to this one, so Members does not repeat its count. */
  function tabButton(tab, kind, leadsBeside) {
    var on = ui.tab === tab[0] && !(ui.partyScreen && tab[0] === 'today' && partyMenu('railbtn'));
    var label = kind === 'short' ? tab[3] : tab[1];
    if (tab[0] === 'floor') {
      var floorHash = String(location.hash || '');
      if (!liveDesk() && (floorHash === '#card-rescue' || floorHash === '#rescue')) label = kind === 'short' ? 'Rescue' : 'Card rescue';
      else if (/^#(failed-payments|dunning|card-rescue|rescue)$/.test(floorHash)) label = kind === 'short' ? 'To fix' : 'Payments to fix';
    }
    if (tab[0] === 'people') askPipelineCount();
    if (tab[0] === 'lifelinks') window.CrmLifeLinks.pull(priceCtx());
    var badge = tab[0] === 'people' ? (leadsBeside ? '' : countBadge(pipelineCounts().leads)) : tab[0] === 'family-requests' ? countBadge(window.CrmFamilyRequests.count()) : tab[0] === 'lifelinks' ? countBadge(window.CrmLifeLinks.count()) : (tab[0] === 'inbox' && center() ? countBadge(center().badge(ui)) : '');
    // A wide side-menu row keeps the icon clear and puts the count on the right, the way Leads already does.
    // The phone bar and the narrow iPad strip keep the count on the icon.
    var onIcon = kind === 'short';
    return '<button type="button" class="' + (kind === 'short' ? 'navbtn' : 'railbtn') + (on ? ' on' : '') + '" data-act="tab" data-tab="' + tab[0] + '"' + (on ? ' aria-current="page"' : '') + '>' +
      '<span class="nav-ico">' + uiLib.icon(tab[2]) + (onIcon ? badge : '') + '</span><span>' + esc(label) + '</span>' + (onIcon ? '' : badge) + '</button>';
  }

  function render() { if (window.CrmSteady) window.CrmSteady.around(renderNow); else renderNow(); }
  function renderNow() {
    if (window.CrmTools && liveSignedIn()) window.CrmTools.ensure({ api: uiLib.api, render: render });
    if (window.CrmLivePages) window.CrmLivePages.settle(ui);
    if (liveDesk() && window.CrmSide) window.CrmSide.settle(ui);
    settleShift();
    // A lead's profile belongs to the page it was opened on. Another page closes it.
    if (ui.leadOpen && ui.leadOpenPage !== pageAddress()) closeLead();
    ensureProductivity();
    if (window.CrmScheduler) window.CrmScheduler.use(window.CrmScheduler.ensureState(store.scheduleState));
    if (window.CrmWaivers) window.CrmWaivers.use(window.CrmWaivers.ensureState(store.waivers));
    var keepY = ui.holdScroll ? window.scrollY : null;
    if (!nav.queued) nav.y = window.scrollY;
    // The same student, class or event stays where it was read to. The payment sheet starts each step at its top.
    var panelOf = { '.drawer .panel': ui.drawer || ui.leadOpen, '.roster-sheet .panel': ui.classOpen, '.event-sheet .panel': ui.eventFocus,
      '.ipad-split-detail': ui.tab === 'schedule' ? ui.classOpen : ui.drawer || ui.leadOpen, '.ipad-split-master': [ui.tab, ui.peopleView, ui.pipelineBucket].join(' '),
      '.tx-refund .panel': window.CrmTransactions && window.CrmTransactions.at ? window.CrmTransactions.at() : '',
      '.cmd-list': 'find ' + (ui.cmdQuery || ''), '.roster-hits': ui.rosterFind && ui.rosterFind.hits };
    var keepPanels = Object.keys(panelOf).concat(ui.holdScroll ? ['.mp-sheet .panel', '.sp-sheet .panel', '.rail', '.more-sheet .panel'] : []).map(function (sel) {
      var panel = panelOf[sel] === (ui.panelOf || {})[sel] ? document.querySelector(sel) : null;
      return [sel, panel ? panel.scrollTop : -1];
    });
    ui.panelOf = panelOf;
    document.body.setAttribute('data-layout', isIpadLandscape() ? 'ipad-land' : isIpadPortrait() ? 'ipad-port' : (mq('(max-width: 767px)') ? 'phone' : 'desktop'));
    if (liveDesk() && !liveSignedIn()) {
      clearParties();
      if (shiftDesk()) shiftDesk().reset();
      document.getElementById('app').innerHTML =
        uiLib.header('staff') +
        '<main class="live-signin">' +
        (window.CrmGoogleSignIn ? window.CrmGoogleSignIn.cardHtml(esc) : uiLib.signCard('staff')) +
        signedOutWays() +
        '</main>' +
        uiLib.toast(ui.toast);
      return;
    }
    var pmTyped = ui.pmSheet ? readPaymentFields() : null;
    var partyTyped = partyDesk() ? partyDesk().keep() : null;
    var sideTyped = window.CrmSide ? window.CrmSide.keep() : null;
    var shiftKept = shiftDesk() ? shiftDesk().keep() : null;
    var noteAt = noteCursor();
    var splitSeat = window.CrmSplitPay ? window.CrmSplitPay.beforeDraw() : null;
    document.getElementById('app').innerHTML =
      (liveDesk() ? uiLib.header('staff').replace('class="utility"', 'class="utility desk-title"') : uiLib.header('staff')) +
      (liveDesk() && window.CrmSide ? window.CrmSide.barHtml(schoolBar(), sideCtx()) : schoolBar()) +
      '<div class="desk">' + staffRail() + '<main class="desk-main">' +
      uiLib.toast(ui.toast) +
      screen() +
      '</main></div>' +
      '<nav class="bottom staff-tabs" aria-label="Front desk">' +
      bottomNav() +
      '</nav>' + composeFab() + moreSheet() + connectSheet() +
      // From the back to the front: the class list or event, the student opened from it, then payments and messages.
      classRosterSheet() + eventDetailSheet() + drawer() + leadDrawer() + checkInBar() + walkinPaymentSheet() + qboDrawer() +
      (window.CrmTransactions ? window.CrmTransactions.dialog(moneyCtx()) : '') + (window.CrmEventCancel ? window.CrmEventCancel.dialog(eventCancelCtx()) : '') +
      (window.CrmSplitPay ? window.CrmSplitPay.dialog(moneyCtx()) + window.CrmSplitUnpaid.dialog(moneyCtx()) : '') +
      (window.CrmViewAs ? window.CrmViewAs.dialog(esc) : '') +
      (window.CrmBillingRun ? window.CrmBillingRun.dialog(moneyCtx()) : '') +
      (partyDesk() ? partyDesk().dialog(partyCtx()) : '') + gnDialogs() +
      (window.CrmEventMessages ? window.CrmEventMessages.sheetHtml(eventMessagesCtx()) : '') + composeSheet() +
      (window.CrmMessageCompose ? window.CrmMessageCompose.pickerHtml(composeLinkState()) : '') +
      cmdPalette() +
      (window.CrmStudio ? window.CrmStudio.bubbleHtml(studioCtx()) : '');
    if (pmTyped) restorePaymentFields(pmTyped);
    if (partyTyped) partyDesk().restore(partyTyped);
    if (sideTyped) window.CrmSide.restore(sideTyped);
    if (shiftDesk()) shiftDesk().restore(shiftKept);
    if (noteAt) noteCursor(noteAt);
    if (liveDesk() && ui.tab === 'today' && window.CrmLiveHome) window.CrmLiveHome.measure(document);
    stampSchool();
    if (window.CrmSplitPay) window.CrmSplitPay.afterDraw(splitSeat);
    document.querySelectorAll('.roster-select-page').forEach(function (box) {
      box.indeterminate = box.getAttribute('data-mixed') === '1';
    });
    var adminOn = document.querySelector('.admin-tabs button.on');
    if (adminOn && adminOn.scrollIntoView) adminOn.scrollIntoView({ inline: 'nearest', block: 'nearest' });
    if (window.CrmWaivers) window.CrmWaivers.mount(document);
    if (window.CrmShopCustom) window.CrmShopCustom.mount(document);
    var homeOps = document.querySelector('.home-ops');
    if (homeOps) homeOps.addEventListener('toggle', function () { ui.homeOpsOpen = homeOps.open; });
    var billingSettings = document.querySelector('.fin-settings');
    if (billingSettings) billingSettings.addEventListener('toggle', function () { ui.billingSettingsOpen = billingSettings.open; });
    if (keepY != null) window.scrollTo(0, keepY);
    if (window.CrmSide) window.CrmSide.show();
    keepPanels.forEach(function (row) {
      var panel = row[1] >= 0 ? document.querySelector(row[0]) : null;
      if (!panel) return;
      panel.style.animation = 'none'; // already open, so do not slide in again
      panel.scrollTop = row[1];
    });
    ui.holdScroll = false;
    // Going back: the page may still be loading, so ask for the old place again until it is tall enough.
    if (nav.wantY != null) { if (Date.now() > nav.wantUntil) nav.wantY = null; else window.scrollTo(0, nav.wantY); }
    queueAddress();
    if (window.CrmFirstClass) window.CrmFirstClass.refocus();
    if (window.CrmStudio) window.CrmStudio.placeQuick();
    if (window.CrmMessageCompose) {
      window.CrmMessageCompose.trackFocus(['msg-body', 'msg-subject', 'staff-draft', 'review-message']);
    }
    if (window.CrmEventMessages) window.CrmEventMessages.drawn(ui);
    // Last: it lays its box over the message boxes that are on the page now.
    if (window.CrmEmailPictures) window.CrmEmailPictures.mount();
    if (ui.tab === 'inbox' && ui.inboxView === 'newsletters' && window.CrmNewsletterStudio) {
      window.CrmNewsletterStudio.bind({ live: true, api: uiLib.api, render: render, toast: toast, schools: previewSchools() });
    }
    if (ui.composeFocusId) {
      var focused = document.getElementById(ui.composeFocusId);
      if (focused) {
        focused.focus();
        if (ui.composeCursor != null) {
          try { focused.setSelectionRange(ui.composeCursor, ui.composeCursor); } catch (err) { /* inputs without selection */ }
        }
      }
      ui.composeFocusId = '';
      ui.composeCursor = null;
    }
    if (ui.cmdOpen) {
      var cmdBox = document.getElementById('cmd-q');
      if (cmdBox) {
        cmdBox.focus();
        try { cmdBox.setSelectionRange(cmdBox.value.length, cmdBox.value.length); } catch (err) { /* older browsers */ }
      }
    }
    if (window.__shiftTick) clearInterval(window.__shiftTick);
    if (ui.tab === 'shift' || (ui.tab === 'today' && ui.todayView === 'tasks')) {
      window.__shiftTick = setInterval(function () {
        var el = document.getElementById('shift-elapsed');
        if (!el) return;
        var punch = deskState().punch;
        el.textContent = formatElapsed(elapsedMs(punch, Date.now()));
      }, 1000);
    }
  }

  /* ---- Back, and a link for every page, student, class and event ----
   * go(hash) names the page. syncAddress() runs once after a tap, compares what is open now with
   * the browser's history entry, and adds one entry when a page, a student, a class or an event
   * was opened. Typing, filters, Find, messages and payment sheets are never in an entry, so Back
   * cannot open one again or repeat what it did. An entry holds { page, layers, y, from }. */
  var nav = { page: location.hash || '', now: null, y: 0, wantY: null, wantUntil: 0, queued: false, leaving: false, replace: false, arrived: false, skipHash: null };
  var LAYER_HASH = /^#(class|event|member|lead)\/([^/]+)$/;
  try { history.scrollRestoration = 'manual'; } catch (err) { /* older browsers */ }

  /** The Go Ninja side has its own Back in ui/side.js: a step for each of its pages, and one for a sheet, a child's
   *  page, Find, one party or one conversation that is open. There this file only writes the address, and adds no
   *  entry of its own. Both and the LVLUP side are never here. See ui/HOOKS-side.md. */
  function sideSteps() { return sideNow() === 'goninja'; }

  function go(hash, push) {
    if (sideSteps()) {
      nav.page = hash;
      try { history.replaceState(null, '', hash); } catch (err) { /* file preview */ }
      return;
    }
    if (!nav.queued) nav.y = window.scrollY;
    nav.page = hash;
    if (push === false) nav.replace = true;
    queueAddress();
  }

  function queueAddress() {
    if (nav.queued) return;
    nav.queued = true;
    Promise.resolve().then(syncAddress);
  }

  /** The page that is showing, whichever way it was opened. */
  function pageAddress() {
    var said = nav.page;
    var ours = function (desk, other) { return desk && desk.ownsHash(said) ? said : other; };
    if (ui.tab === 'today') return ui.partyScreen ? '#parties' : '#today';
    if (ui.tab === 'people') {
      if (ui.peopleView === 'pipeline') return stageHash(ui.pipelineBucket);
      if (ui.peopleView === 'settings') return said.indexOf('#settings') === 0 ? said : '#settings';
      if (ui.peopleView === 'belttest') return '#testing';
      if (!ui.peopleView || ui.peopleView === 'members') return said.indexOf('#members/') === 0 ? said : '#members';
      return '#' + ui.peopleView;
    }
    if (ui.tab === 'inbox') return { family: '#inbox', history: '#messages-history', system: '#messages-system', newsletters: '#newsletters' }[ui.inboxView] || '#messages';
    if (ui.tab === 'money') return { run: '#billing-run', transactions: '#transactions', tax: '#sales-tax', doing: '#doing' }[ui.moneyView] || '#billing';
    if (ui.tab === 'pos') return ours(window.CrmPosDesk, '#pos');
    if (ui.tab === 'floor') return ours(window.CrmFloorDesk, '#floor');
    if (ui.tab === 'pulse') return ours(window.CrmPulse, '#pulse');
    return '#' + (ui.tab || 'today');
  }

  /** What is open over the page, from the back to the front. */
  function layersNow() {
    return [ui.classOpen ? '#class/' + ui.classOpen : '', ui.eventFocus ? '#event/' + ui.eventFocus : '', ui.drawer ? '#member/' + ui.drawer : '', ui.leadOpen ? '#lead/' + ui.leadOpen : '', ui.waiverScreen ? '#waiver' : ''].filter(Boolean);
  }

  function entryKey(entry) { return [entry.page].concat(entry.layers).join(' '); }
  function linkOf(entry) {
    var links = entry.layers.filter(function (layer) { return LAYER_HASH.test(layer); });
    return links.length ? links[links.length - 1] : entry.page;
  }
  function ownEntry(state) { return state && state.desk === 1 && Array.isArray(state.layers) ? state : null; }
  function writeEntry(how, entry) {
    nav.now = entry;
    try { history[how](entry, '', linkOf(entry)); } catch (err) { /* file preview */ }
  }

  function syncAddress() {
    nav.queued = false;
    // Nothing of an entry from Both or the LVLUP side is kept, so the first page after the Go Ninja side starts new.
    if (sideSteps()) { nav.now = null; nav.arrived = false; nav.replace = false; nav.leaving = false; return; }
    if (nav.leaving || ui.profileScreen || (liveDesk() && !liveSignedIn())) return;
    var here = { desk: 1, page: pageAddress(), layers: layersNow(), y: 0, from: '' };
    var was = ownEntry(history.state);
    nav.page = here.page;
    var arrived = nav.arrived;
    nav.arrived = false;
    if (!was) { // the first page. An old saved link keeps its own words until something is opened.
      nav.replace = false;
      nav.now = here;
      // A step that the Go Ninja side wrote has the address of one of its pages, so this page's address goes over it.
      var theirs = !!history.state && history.state.gn === 1;
      try { if (theirs) history.replaceState(here, '', linkOf(here)); else history.replaceState(here, ''); } catch (err) { /* file preview */ }
      return;
    }
    if (entryKey(was) === entryKey(here)) { nav.replace = false; return; }
    if (arrived) { // Back or Forward brought us here. A step added now would hold a person on this page and drop Forward.
      nav.replace = false;
      here.from = was.from;
      here.y = was.y;
      writeEntry('replaceState', here);
      return;
    }
    var samePage = was.page === here.page;
    // Closing what a tap opened is the same as Back, so the two never pile up.
    if (samePage && here.layers.length < was.layers.length && was.from === entryKey(here)) {
      nav.leaving = true;
      history.back();
      return;
    }
    if (nav.replace || (samePage && here.layers.length < was.layers.length)) {
      here.from = was.from;
      here.y = was.y;
      nav.replace = false;
      writeEntry('replaceState', here);
      return;
    }
    try { history.replaceState(Object.assign({}, was, { y: nav.y }), ''); } catch (err) { /* file preview */ }
    here.from = entryKey(was);
    writeEntry('pushState', here);
    if (!samePage) { nav.wantY = null; window.scrollTo(0, 0); }
  }

  /** A form or a message that is open on top. Back closes it first and leaves the page alone. */
  function closeTopSheet() {
    if (document.getElementById('enroll-desk-root')) { // It asks first when something is typed.
      if (typeof KeyboardEvent === 'function') document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      return true;
    }
    var open = [].slice.call(document.querySelectorAll('.cmd-back, .sheet:not(.roster-sheet):not(.event-sheet) > .sheet-back, .sdc-sheet > .sdc-back'));
    var top = open[open.length - 1];
    if (!top) return false;
    // A payment that is being sent keeps its button off, so the sheet stays until the answer.
    if (!top.disabled) top.click();
    return true;
  }

  function readAddress(hash) {
    var link = LAYER_HASH.exec(hash);
    var page = nav.now ? nav.now.page : link ? { class: '#schedule', event: '#events', member: '#members', lead: '#leads' }[link[1]] : '';
    return { desk: 1, page: link ? page : hash || '#today', layers: link ? [hash] : [], y: 0, from: nav.now ? entryKey(nav.now) : '' };
  }

  /** A link that was cut off or damaged opens the page under it, not an empty screen. */
  function linkId(text) { try { return decodeURIComponent(text); } catch (e) { return ''; } }

  function openLayers(layers) {
    var want = { class: '', event: '', member: '', lead: '' };
    (layers || []).forEach(function (layer) { var part = LAYER_HASH.exec(layer); if (part) want[part[1]] = linkId(part[2]); });
    ui.waiverScreen = '';
    if (ui.classOpen !== want.class) { ui.classOpen = want.class; ui.classLink = want.class && !classById(want.class) ? want.class : ''; ui.liveSessionRoster = null; if (want.class && liveSignedIn()) pullSessionRoster(want.class); }
    if ((ui.eventFocus || '') !== want.event) { if (want.event) openEvent(want.event); else closeEvent(); }
    if ((ui.drawer || '') !== want.member) { if (want.member) openMember(want.member); else closeMember(); }
    if ((ui.leadOpen || '') !== want.lead) { if (want.lead) openLead(want.lead); else closeLead(); }
  }

  /** Puts a page, and what was open over it, back on the screen. Nothing is sent. */
  function showEntry(entry) {
    var samePage = pageAddress() === entry.page;
    nav.page = entry.page;
    nav.arrived = true;
    ui.cmdOpen = false;
    ui.moreOpen = false;
    if (!samePage) { ui.classOpen = ''; closeEvent(); closeMember(); closeLead(); ui.waiverScreen = ''; ui.partyScreen = ''; showPage(entry.page); }
    openLayers(entry.layers);
    if (samePage) ui.holdScroll = true;
    else { nav.wantY = entry.y || 0; nav.wantUntil = Date.now() + 5000; }
    render();
  }

  window.addEventListener('popstate', function () {
    if (sideSteps()) { nav.leaving = false; return; } // ui/side.js closes what is open and goes one page back
    var entry = ownEntry(history.state);
    nav.skipHash = location.hash;
    if (nav.leaving) { // we asked for this step ourselves
      nav.leaving = false;
      nav.now = entry;
      queueAddress();
      return;
    }
    if (nav.now && closeTopSheet()) {
      try { history.pushState(nav.now, '', linkOf(nav.now)); } catch (err) { /* file preview */ }
      nav.skipHash = location.hash;
      return;
    }
    var stays = entry && ui.drawer && entry.layers.indexOf('#member/' + ui.drawer) >= 0;
    var keepsEvent = entry && ui.eventFocus && entry.layers.indexOf('#event/' + ui.eventFocus) >= 0;
    if (nav.now && ((!stays && !mayLeaveMember()) || (!keepsEvent && !mayLeaveEvent()))) {
      try { history.pushState(nav.now, '', linkOf(nav.now)); } catch (err) { /* file preview */ }
      nav.skipHash = location.hash;
      return;
    }
    if (!entry) { entry = readAddress(location.hash); try { history.replaceState(entry, ''); } catch (err) { /* file preview */ } }
    nav.now = entry;
    showEntry(entry);
  });
  // Leaving the CRM, or a reload. The browser asks in its own words.
  window.addEventListener('beforeunload', function (event) { if (memberTyped() || eventTyped() || noteLeft() || (shiftDesk() && shiftDesk().unsaved())) { event.preventDefault(); event.returnValue = ''; } });
  ['wheel', 'touchstart', 'keydown', 'mousedown'].forEach(function (kind) {
    document.addEventListener(kind, function () { nav.wantY = null; }, { passive: true, capture: true });
  });

  /** Changes to an event that are not saved yet. */
  function eventTyped() { return (!!ui.eventEditor && ui.eventTyped === true) || !!(window.CrmTournamentDesk && window.CrmTournamentDesk.typed()); }
  function mayLeaveEvent() {
    if (window.CrmTournamentDesk && !window.CrmTournamentDesk.mayLeave()) return false;
    if (!eventTyped()) return true;
    if (!window.confirm('Close without saving? What you typed will be gone.')) return false;
    ui.eventTyped = false;
    return true;
  }
  /** A note that was typed and not saved, on any student. It is still there after Back, and gone after a reload. */
  function noteLeft() { return Object.keys(ui.noteDrafts || {}).some(function (id) { return String(ui.noteDrafts[id] || '').trim() !== ''; }); }
  /** A form on the student's page that nobody saved: their details, a parent's, or a new incident. Notes are kept, so they are not asked about. */
  function memberTyped() { return !!ui.drawer && ((incidentTyped(ui.drawer) && !ui.incidentBusy) || !!(window.CrmMemberEdit && window.CrmMemberEdit.typed && window.CrmMemberEdit.typed(ui, ui.drawer))); }
  /** Asked before Close, Back or another student. False means: stay on this one, with everything as it was typed. */
  function mayLeaveMember() {
    if (!memberTyped()) return true;
    if (!window.confirm('Close without saving? What you typed will be gone.')) return false;
    incidentDone(ui.drawer);
    ui.memberEdit = null;
    return true;
  }

  /* ---- one lead, opened (ui/lead-profile.js) ---- */
  function leadDesk() { return liveDesk() && window.CrmLeadProfile ? window.CrmLeadProfile : null; }
  function leadCtx() {
    return {
      esc: esc, api: uiLib.api, render: function () { ui.holdScroll = true; render(); }, toast: toast, icon: uiLib.icon, today: store.today,
      query: sideQuery(), compose: can('messaging') ? openQuickCompose : null, openMember: openMember, openLead: openLead,
      view: ui.peopleView || '', school: store.schoolScope || 'all', side: sideNow(), seesContact: !ui.actorCoach, schoolName: function (id) { return (uiLib.school(id) || {}).name || 'this school'; },
      enroll: !ui.actorCoach ? function (leadId) { openEnrollment(leadId); } : null,
      showInList: function (lead) { showLeadInList(lead); },
      // Enroll looks the lead up by id, so it has to know a lead that is on no list on the screen.
      loaded: function (lead) {
        ui.foundLead = { kind: 'lead', id: lead.id, name: lead.name, guardianName: lead.parentName, childAge: lead.age === null || lead.age === undefined ? null : String(lead.age), locationId: lead.locationId, pipelineStatus: lead.stage };
      },
      changed: function () { if (ui.tab === 'people' && ui.peopleView === 'pipeline') pullPipeline(); },
    };
  }
  /** Opens a lead's profile over the page that is there. hint: { name, parent, locationId } of the row that was tapped. */
  function openLead(id, hint) {
    if (!id) return;
    if (!leadDesk()) { ui.leadPick = id; ui.holdScroll = true; render(); return; } // sample data has no profile to read
    if (ui.drawer) { if (!mayLeaveMember()) { ui.holdScroll = true; render(); return; } closeMember(); }
    ui.cmdOpen = false;
    ui.moreOpen = false;
    ui.leadOpen = id;
    ui.leadOpenPage = pageAddress();
    ui.leadPick = id;
    ui.holdScroll = true;
    leadDesk().open(leadCtx(), id, hint || null);
    render();
  }
  function closeLead() {
    ui.leadOpen = '';
    if (window.CrmLeadProfile) window.CrmLeadProfile.close();
  }
  /** The Leads or Trials list, at this lead. */
  function showLeadInList(lead) {
    closeLead();
    ui.classOpen = '';
    ui.pipeQ = lead.name || '';
    if (sideNow() !== 'goninja' && lead.locationId && store.schoolScope && store.schoolScope !== 'all' && store.schoolScope !== lead.locationId) applyScope(lead.locationId, false);
    openMemberStage(lead.stage === 'new' || lead.stage === 'lost' ? 'leads' : 'trials');
    ui.leadPick = lead.id;
    render();
  }
  function leadDrawer() {
    if (!ui.leadOpen || !leadDesk()) return '';
    if (isIpadLandscape() && ui.tab === 'people') return '';
    return '<div class="drawer lead-drawer" role="dialog" aria-modal="true" aria-label="Lead"><div class="panel">' + leadDesk().html(leadCtx()) + '</div></div>';
  }

  function closeMember() {
    ui.drawer = '';
    ui.drawerRefused = '';
    if (window.CrmPlanChange) window.CrmPlanChange.close();
    ui.lifeForm = '';
    ui.incidentForm = false;
    ui.incidentOpen = '';
  }

  /** The event's details and who is signed up. A link can arrive before the events do. */
  function openEvent(id) {
    openEventEditor(id, true);
    ui.eventFocus = id;
    ui.rosterAdd = '';
    var row = catalogEvents().filter(function (item) { return item.id === id; })[0];
    ui.eventWaiting = row ? '' : id;
    if (!row) return;
    if (rosterUsesLiveApi(row)) setRosterLoadState(id, 'loading', '');
    render();
    loadLiveEventRoster(id);
  }

  function closeEvent() {
    if (!ui.eventFocus) return;
    ui.eventTyped = false;
    ui.eventFocus = '';
    ui.eventEditor = '';
    ui.eventWaiting = '';
    ui.rosterAdd = '';
    closeMove();
  }

  function checkInCtx() {
    return {
      ui: ui, esc: esc, api: uiLib.api, render: render, school: uiLib.school,
      today: ui.crmToday, todayError: ui.crmTodayError, todayOn: store.today,
      openMember: openMember,
      changed: function (id) {
        pullLiveToday();
        if (ui.tab === 'today') askHomeRosters(true);
        if (window.CrmClassList && window.CrmClassList.changed) window.CrmClassList.changed(id);
        if (ui.classOpen) pullSessionRoster(ui.classOpen);
        if (ui.drawer === id) loadMemberDesk(findPerson(id));
      },
    };
  }

  /** The result of a check-in, in one place for every page: a bar over the bottom of the screen. It names the
   * student, who may be someone else found with Find. Another page starts without the good results of the last. */
  function checkInBar() {
    if (!liveDesk() || !window.CrmCheckIn) return '';
    if (ui.checkInTab !== ui.tab) { ui.checkInTab = ui.tab; window.CrmCheckIn.settle(); }
    return window.CrmCheckIn.barHtml(esc, ui.cmdOpen ? 'find' : ui.drawer || ui.eventFocus || classById(ui.classOpen) ? 'sheet' : 'page');
  }

  /* ---- Pages that live in their own files (see ui/HOOKS.md) ----
   * Each is used only when its file is on the page. Without it, the page is as it was. */

  /** For CrmClassList. where: 'sheet' (the class list over the page), 'side' (beside the calendar), 'below' (under it) or 'today'. */
  function classListCtx(where) {
    return {
      ui: ui, esc: esc, api: uiLib.api, render: function () { ui.holdScroll = true; render(); }, rules: rules, school: uiLib.school,
      today: store.today, now: clockNow(), where: where || 'sheet', can: can, checkIn: checkInCtx(), toast: toast,
      openMember: openMember, compose: can('messaging') ? openQuickCompose : null, manySchools: severalSchools(), side: sideNow() === 'both' ? '' : sideNow(),
      // lead: { id, name, parent, age, locationId, status }. Opens that lead's profile over the class.
      openLead: function (lead) { goLead(lead.id, lead); },
      enroll: !ui.actorCoach ? function (leadId) { ui.classOpen = ''; openEnrollment(leadId); } : null,
      // Today's card of first classes, the calls, and the pipeline say the same child came.
      leadMarked: function () {
        if (window.CrmFirstClass) window.CrmFirstClass.load(firstCtx());
        if (ui.peopleView === 'pipeline') pullPipeline();
      },
      isOpen: function (id) { return ui.classOpen === id || (ui.tab === 'today' && (ui.homeOpen || []).indexOf(id) >= 0); },
    };
  }

  /** For CrmMembersList. The view is in the address ("#members/card-problem"), so Back keeps it. */
  function membersListCtx() {
    var said = pageAddress();
    return {
      ui: ui, esc: esc, api: uiLib.api, render: function () { ui.holdScroll = true; render(); }, rules: rules, school: uiLib.school,
      today: store.today, scope: store.schoolScope || 'all', can: can, seesMoney: can('billing'), toast: toast, money: uiLib.money,
      openMember: openMember, compose: can('messaging') ? openQuickCompose : null, manySchools: severalSchools(),
      // Students the open list does not have: on hold, canceled, found by a second parent, or at another school.
      search: function (query, everywhere, drawn) { return studentSearch('members', query, { place: everywhere ? '' : currentScope(), side: sideNow(), find: true, drawn: drawn }); },
      searchAgain: function () { searchAgain('members'); },
      beside: isIpadLandscape() && !!ui.drawer, ready: !!ui.deskAnswered,
      view: membersView(said),
      setView: function (view) { go(view ? '#members/' + encodeURIComponent(view) : '#members', false); ui.holdScroll = true; render(); },
    };
  }
  /** A link that was cut off or damaged opens the plain list. */
  function membersView(said) {
    try { return said.indexOf('#members/') === 0 ? decodeURIComponent(said.slice(9)) : ''; } catch (e) { return ''; }
  }
  function membersList() { return liveDesk() && sideNow() !== 'goninja' && ui.tab === 'people' && (ui.peopleView || 'members') === 'members' && window.CrmMembersList && !window.CrmMembersList.off && window.CrmMembersList || null; }
  function seesDoing() { return liveDesk() && !!window.CrmOwnerNumbers && seesMoney(); }

  function classBookCtx() {
    return {
      ui: ui, esc: esc, api: uiLib.api, render: render, rules: rules, sessions: ui.liveSessions, error: ui.liveSessionsError,
      today: store.today, now: clockNow(), mayAddCard: can('billing'),
      changed: function (id) { pullLiveSessions(); if (ui.drawer === id) loadMemberDesk(findPerson(id)); },
    };
  }

  function clockNow() {
    return new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Chicago', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date());
  }

  /** The profile opens over the page it was tapped on. A student outside the loaded list still
   * opens. Their school stays blank until the row or the server says it: a wrong one would send
   * their check-in or payment to the wrong school. */
  var STUDENT_ID = /^[0-9a-f]{8}-[0-9a-f-]{27}$/i;
  function openMember(id, row) {
    if (!id) return;
    var again = id === ui.drawer;
    if (!again && !mayLeaveMember()) { ui.holdScroll = true; render(); return; }
    captureEventEditorDraft(); // The event under the student keeps what was typed.
    if (liveDesk() && !findPerson(id)) {
      ui.knownPeople = ui.knownPeople || {};
      ui.knownPeople[id] = Object.assign(mapMember({ id: id, name: (row && row.getAttribute('data-name')) || 'Student' }), { school: (row && row.getAttribute('data-school')) || '' });
    }
    ui.drawer = id;
    closeLead(); // one profile at a time
    ui.drawerRefused = liveDesk() && !STUDENT_ID.test(id) ? id : '';
    ui.waiverScreen = ''; // The sign page is about one student. Another profile closes it.
    ui.leadPick = '';
    ui.holdScroll = true;
    ui.quickId = '';
    ui.editPay = false;
    ui.lifeForm = '';
    ui.transferDraft = null;
    if (!again) ui.incidentForm = false;
    ui.incidentOpen = '';
    ui.noteEditId = '';
    // A form that was started for this student is still here when the page was left without closing them.
    if (!ui.memberEdit || ui.memberEdit.id !== id) ui.memberEdit = null;
    ui.pipeStep = null;
    ui.memberDeskError = '';
    ui.notesError = '';
    var opened = findPerson(ui.drawer);
    render();
    if (ui.drawerRefused) return;
    loadMemberNotes(opened);
    loadBlackBeltCard(opened);
    loadMemberDesk(opened);
  }

  function studioCtx() {
    return {
      esc: esc,
      icon: uiLib.icon,
      store: store,
      ui: ui,
      asOf: store.today,
      schoolId: schoolId(),
      live: uiLib.dataMode() === 'live',
      liveDesk: liveDesk(),
      preview: deskPeople(),
      api: uiLib.api,
      save: save,
      render: render,
      toast: toast,
      growthCells: growthCells(),
      inView: inView,
      sideSchools: sideNow() === 'both' ? null : previewSchools().map(function (row) { return row.id; }).filter(function (id) { return window.CrmSide.holds(id); }),
      beltFrame: beltFrame,
      degreeBars: degreeBarsHtml,
    };
  }

  function schedCtx() {
    var allowed = ui.allowedSchools;
    return Object.assign({
      rules: rules, classById: classById, sessions: ui.liveSessions, reloadSessions: pullLiveSessions, compose: can('messaging') ? openQuickCompose : null, mayCancel: mayCancelClass(),
      familiesTold: function () { if (window.CrmFirstClass && sideNow() !== 'goninja') window.CrmFirstClass.load(firstCtx()); },
      openSchedule: function () { if (ui.tab !== 'schedule') { ui.tab = 'schedule'; ui.drawer = ''; ui.moreOpen = false; go('#schedule'); } },
      schools: previewSchools().map(function (row) { return row.id; }).filter(function (id) { return !allowed || !allowed.length || allowed.indexOf(id) >= 0; }),
    }, studioCtx());
  }

  /** Who can pay at the register: any student of this login's schools, the school that is picked first. `state` says why the list may be short. */
  function shopPeople(query) {
    ensureLiveMembers();
    var asked = studentSearch('shop', query, { find: true });
    var here = currentScope();
    var rows = deskPeople().filter(function (row) { return row && row.role !== 'parent' && nameFar(row, query) < ONLY_SCHOOL; }).map(function (row) {
      var name = memberNameParts(row);
      return { id: row.id, first: name.first, last: name.last, school: memberSchoolId(row), status: row.status || '', parent: '', far: nameFar(row, query) };
    });
    var seen = {};
    rows.forEach(function (row) { seen[row.id] = row; });
    searchRows(asked).forEach(function (hit) {
      if (hit.kind === 'lead') return;
      if (seen[hit.id]) seen[hit.id].parent = hit.parent;
      else rows.push({ id: hit.id, first: hit.title, last: '', school: hit.locationId, status: hit.status, parent: hit.parent, far: 2 });
    });
    rows.sort(function (a, b) { return a.far - b.far || (b.school === here ? 1 : 0) - (a.school === here ? 1 : 0); });
    return {
      rows: rows.map(function (row) { return Object.assign(row, { about: [uiLib.school(row.school).name, row.parent ? 'Parent ' + row.parent : ''].filter(Boolean).join(' · ') + statusBit(row.status) }); }),
      more: asked.more,
      state: asked.state === 'error' || ui.liveMembersState === 'error' ? 'error' : asked.state === 'loading' || liveRosterPending() ? 'loading' : 'ready',
    };
  }

  function posCtx() {
    return {
      esc: esc,
      money: uiLib.money,
      school: uiLib.school,
      people: deskPeople,
      findPeople: shopPeople,
      person: findPerson,
      mayCash: mayCash(),
      store: store,
      schoolId: function () { return currentScope() || 'all'; },
      save: save,
      render: render,
      toast: toast,
      icon: uiLib.icon,
      api: uiLib.api,
      live: uiLib.dataMode() === 'live',
      token: uiLib.token,
      chargesOn: ui.chargesOn === true,
      posChargesOn: ui.posChargesOn === true,
    };
  }

  function floorCtx() {
    return {
      esc: esc,
      money: uiLib.money,
      school: uiLib.school,
      people: deskPeople(),
      store: store,
      schoolId: function () { return currentScope() || 'all'; },
      classesToday: function () { return classesHere(store.today); },
      save: save,
      render: render,
      toast: toast,
      icon: uiLib.icon,
      api: uiLib.api,
      live: uiLib.dataMode() === 'live',
      token: uiLib.token,
      checkIn: checkInCtx(), can: can, mayCash: mayCash(),
    };
  }

  /** The school of the open profile. Its payments follow that school, not the one picked at the top. */
  function personSchool() {
    var who = ui.drawer ? findPerson(ui.drawer) : null;
    return who ? who.school : '';
  }

  /** Payment panels keep the page where it is when they redraw. */
  function moneyCtx() {
    return Object.assign(floorCtx(), {
      render: function () { ui.holdScroll = true; render(); },
      mayBill: can('billing', personSchool()),
      mayTake: can('pos', personSchool()),
      memberChanged: function (id) { if (ui.drawer === id) loadMemberDesk(findPerson(id)); },
      // The refund window canceled a booking, and another page may still show it.
      bookingChanged: function (booking, answer) {
        if (booking.kind === 'event' && ui.eventFocus === booking.eventId) loadLiveEventRoster(booking.eventId);
        if (booking.kind === 'party' && partyDesk()) partyDesk().changed();
        if (booking.kind === 'camp' && window.CrmCampsDesk && answer && answer.session) { window.CrmCampsDesk.put(answer.session); window.CrmCampsDesk.dropRow(answer.session.id, booking.id); }
      },
    });
  }

  /** The Go Ninja party board, or null in the preview studio, which shows sample parties. */
  function partyDesk() { return uiLib.dataMode() === 'live' ? window.CrmPartyDesk || null : null; }
  /** A shared iPad: the next person never sees the parties, children, contacts, or forms of the one before. */
  function clearParties() { ui.studentSearches = {}; ['CrmPartyDesk', 'CrmClassList', 'CrmMembersList', 'CrmGnKid', 'CrmCampsDesk', 'CrmAfterSchoolSpots', 'CrmAfterSchool', 'CrmEventCancel', 'CrmWebAsks', 'CrmReferrals', 'CrmTournamentDesk', 'CrmPriceSheet', 'CrmBadges', 'CrmLifeLinks', 'CrmMyLessons'].forEach(function (name) { if (window[name] && window[name].reset) window[name].reset(); }); }
  /** Who the server says is signed in. Somebody else than before starts with nothing on screen. */
  function setActor(email) {
    if (ui.actorEmail && email && ui.actorEmail !== email) { clearParties(); if (shiftDesk()) shiftDesk().reset(); ui.actorRole = ''; }
    ui.actorEmail = email;
  }
  function partyCtx() {
    return Object.assign(moneyCtx(), {
      known: !liveDesk() || ui.schoolsKnown === true, allowed: ui.allowedSchools, inView: inView, loadAccept: loadAcceptJs,
      shown: !!ui.partyScreen && ui.tab === 'today', place: partyPlace(), near: partyNear(),
    });
  }
  /** The Go Ninja location chosen at the top, on the Go Ninja side or with both sides on screen. Parties show that one only. */
  function partyPlace() {
    var scope = sideNow() === 'both' ? store.schoolScope || 'all' : sideNow() === 'goninja' ? window.CrmSide.scope() : '';
    return String(scope).indexOf('goninja') === 0 ? scope : '';
  }
  /** With a LVLUP school chosen, Parties open on the Go Ninja location in the same town. The other one is a tap away. */
  var PARTY_NEAR = { waunakee: 'goninjaW', verona: 'goninjaV' };
  function partyNear() {
    return sideNow() === 'both' ? PARTY_NEAR[store.schoolScope || 'all'] || '' : '';
  }
  /** Parties in the menus, only for a login with a Go Ninja location. */
  function partyMenu(cls) {
    if (!partyDesk() || !partyDesk().mine(partyCtx()) || sideNow() === 'lvlup') return '';
    var on = !!ui.partyScreen && ui.tab === 'today';
    return '<button type="button" class="' + cls + (on ? (cls === 'big' ? ' primary' : ' on') : '') + '" data-act="party-list"' + (on ? ' aria-current="page"' : '') + '>' + (cls === 'railbtn' ? '<span class="nav-ico">' + uiLib.icon('cake') + '</span><span>Parties</span>' : 'Parties') + '</button>';
  }

  /* ---- My schedule, Time off, Staff schedule and Hours (ui/shift-desk.js), behind the switch `staff_schedule`.
   * While it is off, the clock link and every page are as before. See ui/HOOKS-shift.md. ---- */
  function shiftDesk() { return liveDesk() ? window.CrmShiftDesk || null : null; }
  function shiftOn() { return !!shiftDesk() && liveSignedIn() && !!window.CrmTools && window.CrmTools.flag('staff_schedule'); }
  /** Before each draw: who is looking and where. `allowed` null is every school, an empty list is none. A saved link to one of these pages opens Today while the switch is off. */
  function settleShift() {
    if (!shiftDesk()) return;
    shiftDesk().use({
      on: shiftOn(), esc: esc, icon: uiLib.icon, toast: toast, role: ui.actorRole || '', guessed: ui.actorGuessed === true,
      email: ui.actorEmail || '', name: ui.actorName || '', allowed: ui.allowedSchools, side: sideNow(), scope: currentScope(),
    });
    if (shiftDesk().owns(ui.tab) && !shiftOn() && liveSignedIn() && window.CrmTools && window.CrmTools.known()) ui.tab = 'today';
  }

  /* ---- The two sides (ui/side.js) and the Go Ninja pages. See ui/HOOKS-side.md. ---- */
  function sideNow() { return liveDesk() && window.CrmSide ? window.CrmSide.now() : 'both'; }
  /** A location of this side, or the one a record already has. */
  function inSide(id, kept) { return sideNow() === 'both' || window.CrmSide.holds(id) || id === kept; }
  function sideQuery() { return sideNow() === 'both' ? [] : window.CrmSide.query(); }
  /** A list that is for one location only waits until one is chosen. */
  function sideAsks() { return sideNow() !== 'both' && (window.CrmSide.waiting() || window.CrmSide.scope() === 'all'); }
  function sideCtx() {
    var sides = ui.center && ui.center.sides;
    return {
      ui: ui, esc: esc, icon: uiLib.icon, can: can, allowed: tabAllowed, ready: function (id) { return pageReady('tab', id); }, wide: railIsExpanded(),
      settingsOn: canOpenSettings(), partiesOn: !!partyDesk() && partyDesk().mine(partyCtx()), clock: staffRow, badge: countBadge, classic: classicDashLink().replace('class="classic-dash"', 'class="big"'),
      unread: center() ? center().badge(ui) : 0, unreadOf: function (side) { return sides ? Number(sides[side]) || 0 : 0; },
      render: function () { ui.holdScroll = true; render(); },
    };
  }
  function sideMenu(where) { return sideNow() === 'goninja' ? window.CrmSide.menuHtml(where, sideCtx()) : null; }
  function sideSwitch(where) { return liveDesk() && window.CrmSide ? window.CrmSide.switcherHtml(sideCtx(), where) : ''; }
  /** After a new side or location: nothing of the old one stays on the screen. `quiet` while the page is being drawn. */
  function sideMoved(quiet) {
    if (sideNow() !== sideWas) {
      // Written to families of the other side: the text and the people are gone, so it is never sent from here.
      ui.basket = []; newMessage(); ui.msgOnly = null; ui.msgTyped = null; ui.msgReview = null; ui.msgSendKey = ''; ui.eventMsg = null; ui.composeOpen = false; ui.composeLinkOpen = false; ui.audPreview = null; ui.reviewPreview = null;
      if (ui.filter === 'hold') ui.filter = 'all';
      ui.pipelineEventId = ''; // an event of the other side would hide everybody, and its box is not on this side
      ui.audRank = 'all'; ui.audProgram = 'all';
      ui.taxReportSchool = ''; ui.taxReportKey = '';
      if (pipeStages().every(function (b) { return b[0] !== ui.pipelineBucket; })) ui.pipelineBucket = 'leads';
      sideWas = sideNow();
    }
    ui.pipelineLive = null; ui.sessionsLiveLoaded = false; ui.liveSessions = null; ui.liveSessionsError = ''; ui.crmToday = null; ui.crmTodayError = '';
    ui.liveLeads = null; ui.liveLeadsTotal = 0; ui.hqLive = null; ui.liveEvents = null; ui.liveThreads = null; ui.liveBilling = null; ui.audSchool = 'all'; ui.spendSchool = '';
    ui.crmVitals = null; ui.homeRosters = {}; // the numbers and class lists of the place before, as when another school is picked
    if (ui.center) { ui.center.open = null; ui.center.thread = null; ui.center.unread = 0; }
    if (!liveSignedIn()) return;
    if (center() && ui.tab === 'inbox') center().reload(centerCtx());
    pullForSchool();
    pullLiveEvents();
    if (ui.inboxView === 'family') pullThreads();
    if (ui.actorLead && sideNow() !== 'goninja' && window.CrmCheckIn) window.CrmCheckIn.loadAhead(checkInCtx());
    if (center()) center().poll(centerCtx());
    if (ui.tab === 'people' && ui.peopleView === 'pipeline') pullPipeline();
    if (!quiet) render();
  }
  function openNinjaHash(hash) {
    var said = /^#(afterschool|camps|nights|academy)(?:\/([\w-]+))?$/.exec(hash || '');
    if (!said || !liveDesk() || !window.CrmSide) return false;
    ui.tab = said[1]; ui.gnOpen = said[2] || '';
    ui.partyScreen = ''; ui.drawer = ''; ui.waiverScreen = ''; ui.classOpen = ''; ui.moreOpen = false; ui.cmdOpen = false;
    if (ui.gnOpen) window.CrmSide.focusOn('cd-title', mq('(max-width: 899px)') || 'show'); // the list that was asked for, not only its dates
    return true;
  }
  function gnCtx() {
    var side = window.CrmSide;
    return Object.assign(moneyCtx(), {
      ui: ui, side: side, scope: side.scope(), locations: side.here(), today: store.today, openMember: openMember, parties: partyCtx(), web: webCtx(), unread: center() ? center().badge(ui) : 0,
      mayEnroll: ui.mayEnroll !== false, moved: sideMoved, nameOf: function (id) { var who = findPerson(id); return who ? memberNameParts(who).name : ''; }, kinds: ui.tab === 'nights' ? ['parent_night_out'] : ui.tab === 'academy' ? ['movement_academy'] : ['summer_week', 'no_school_day'],
      go: function (hash) {
        if (hash === '#parties' && partyDesk()) { ui.tab = 'today'; ui.partyScreen = 'list'; openPartyBoard(); render(); return; }
        if (hash === '#billing') { goPage({ tab: 'money', hash: hash }); return; }
        if (!openNinjaHash(hash)) { goPage(hash === '#messages' ? { tab: 'inbox', hash: hash } : { tab: 'floor', hash: hash, floor: hash }); return; }
        go(hash);
        window.scrollTo(0, 0);
        render();
      },
    });
  }
  /** Money for one person or one spot: the page goes to that location first. It decides which bank account gets the money. */
  function sideFor(place) {
    if (sideNow() === 'both' || !place || window.CrmSide.scope() === place) return;
    window.CrmSide.to(place);
    sideMoved(true);
  }
  /** The page of the Go Ninja side, or '' where today's page stays. */
  function gnScreen() {
    if (!liveDesk() || !window.CrmSide) return '';
    var at = [ui.tab, ui.gnOpen, ui.partyScreen].join('|');
    if (at !== gnAt && window.CrmGnKid) window.CrmGnKid.fresh();
    gnAt = at;
    var ask = window.CrmSide.askHtml(sideCtx());
    if (ask || sideNow() !== 'goninja') return ask;
    var page = { today: ui.partyScreen ? null : window.CrmGoNinjaHome, afterschool: window.CrmAfterSchool, camps: window.CrmCampsDesk, nights: window.CrmCampsDesk, academy: window.CrmCampsDesk }[ui.tab];
    return page ? page.page(gnCtx()) : '';
  }
  var gnAt = '';
  var sideWas = 'both';
  /** An iPad stays open overnight. After midnight every "today" on the page is the new day. */
  function newDay() {
    var day = rules.chicagoToday();
    if (day === store.today || !liveSignedIn() || !window.CrmSide || !window.CrmSide.sides()) return;
    store.today = day;
    if (window.CrmGnKid) window.CrmGnKid.stale('');
    pullForSchool();
    pullLiveEvents();
    ui.holdScroll = true;
    render();
  }
  /** Another iPad may have checked somebody in, so the lists on the screen are read again. */
  function gnRefresh(soon) {
    if (document.hidden) return;
    if (liveDesk()) newDay();
    if (!gnFiles().length || !window.CrmGnKid) return;
    if (['afterschool', 'camps', 'nights', 'academy'].indexOf(ui.tab) >= 0 || (ui.tab === 'today' && !ui.partyScreen)) window.CrmGnKid.refresh(gnCtx(), soon);
  }
  /** What an answer that is on its way was asked for. The side, or the school, may change meanwhile, and
   *  then a slow answer must not replace the newer one. */
  function askedFor() { return sideNow() + '|' + (sideNow() === 'both' ? store.schoolScope || 'all' : window.CrmSide.scope()); }
  /** Camps are on at every Go Ninja location on the screen. */
  function gnCampsOn() { var on = (window.CrmSide.sides() || {}).camps || []; return window.CrmSide.here().every(function (id) { return on.indexOf(id) >= 0; }); }
  function gnFiles() { return sideNow() === 'goninja' ? [window.CrmGnKid, window.CrmGnBooking, window.CrmGnCaller, window.CrmCampsDesk, window.CrmAfterSchoolSpots, window.CrmAfterSchool, window.CrmGoNinjaHome].filter(Boolean) : []; }
  function gnDialogs() {
    var ctx = gnFiles().length ? gnCtx() : null;
    return gnFiles().map(function (file) { return file.dialog ? file.dialog(ctx) : ''; }).join('');
  }

  function pulseCtx() {
    return {
      esc: esc,
      store: store,
      today: store.today,
      inView: inView,
      schoolName: function (id) { return uiLib.school(id).name; },
      classesOn: function (date) {
        return classesHere(date).slice().sort(function (a, b) {
          return (a.time + a.locationId + a.title).localeCompare(b.time + b.locationId + b.title);
        });
      },
      bookings: store.bookings || [],
      people: deskPeople(),
      save: save,
      refresh: function () { render(); },
      toast: toast,
      holdScroll: function () { ui.holdScroll = true; },
      addDays: rules.addDays,
      prettyDate: rules.prettyDate,
      prettyTime: rules.prettyTime,
      replaceHash: function (hash) {
        go(hash);
      },
    };
  }

  function familyGroupsCtx() {
    return {
      esc: esc, live: liveDesk() && !!uiLib.token(), api: uiLib.api, render: render, toast: toast, school: store.schoolScope || 'all',
      draw: function () { ui.holdScroll = true; render(); }, open: function (id) { openMember(id); },
    };
  }

  function referralCtx() {
    return {
      esc: esc, api: uiLib.api, money: uiLib.money, toast: toast, live: liveDesk() && liveSignedIn(),
      render: function () { ui.holdScroll = true; render(); },
      scope: function () { return currentScope() || 'all'; },
      openMember: openMember,
      openPage: function () { ui.tab = 'referrals'; ui.moreOpen = false; window.CrmReferrals.pull(); },
    };
  }
  if (window.CrmReferrals) window.CrmReferrals.start(referralCtx);

  /* ---- My lessons (ui/my-lessons.js), behind the switch `private_lessons_online`. While it is off nothing is drawn. ---- */
  function myLessonsCtx() {
    return {
      esc: esc, api: uiLib.api, live: liveDesk() && liveSignedIn(),
      render: function () { ui.holdScroll = true; render(); },
      schoolName: function (id) { return id ? uiLib.school(id).name : ''; },
    };
  }
  function myLessonsPanel() { return window.CrmMyLessons && window.CrmMyLessons.on() ? window.CrmMyLessons.panel(myLessonsCtx()) : ''; }

  /* ---- The price sheet (ui/price-sheet.js), behind the switch `price_sheet`. While it is off it is in no menu. ---- */
  function priceSheetOn() { return liveDesk() && liveSignedIn() && !!window.CrmPriceSheet && window.CrmPriceSheet.on(); }
  /* ---- Badges (ui/achievements.js), behind the switch `achievements`. While it is off it is in no menu. LVLUP only. ---- */
  function badgesOn() { return liveDesk() && liveSignedIn() && !!window.CrmBadges && window.CrmBadges.on(); }
  /* ---- LifeLinks (ui/lifelinks.js), behind the switch `lifelinks`. While it is off it is in no menu and nothing is asked for. LVLUP only. ---- */
  function lifeLinksOn() { return liveDesk() && liveSignedIn() && !!window.CrmLifeLinks && window.CrmLifeLinks.on(); }
  function priceCtx() {
    return {
      esc: esc, api: uiLib.api, live: liveDesk() && liveSignedIn(),
      render: function () { ui.holdScroll = true; render(); },
      scope: function () { return currentScope() || 'all'; },
      schools: function () { return schoolOptions(); },
    };
  }

  function radarCtx() {
    var live = uiLib.dataMode() === 'live' && !!uiLib.token();
    return {
      esc: esc,
      live: live,
      side: sideNow() === 'both' ? '' : sideNow(),
      api: uiLib.api,
      render: render,
      toast: toast,
      can: can,
      schoolId: function () { return currentScope() || 'all'; },
    };
  }

  function familyCtx() {
    return { esc: esc, live: liveDesk() && !!uiLib.token(), api: uiLib.api, render: render, toast: toast, open: function (id) { openMember(id); }, inView: inView };
  }

  function staffWaiverCtx() {
    return {
      mode: 'staff',
      store: store,
      ui: ui,
      save: save,
      render: render,
      toast: toast,
      person: function () { return findPerson(ui.waiverPerson || ui.drawer || ''); },
      signPlan: staffSignPlan,
      esc: esc,
      api: uiLib.api,
      schoolId: liveDesk() ? currentScope() || 'all' : schoolId(),
      schoolName: function (id) { return uiLib.school(id).name; },
      isAdmin: isAdminStaff(),
    };
  }

  function staffSignPlan() {
    var lib = window.CrmWaivers;
    var who = findPerson(ui.waiverPerson || ui.drawer || 'avery');
    return lib.signPlan(who, [who], ui.waiverFocus, {
      household: false,
      focusId: who.id,
      method: ui.waiverMethod || 'drawn',
      context: ui.waiverContext || null,
      draft: ui.waiverDraft || null,
    });
  }

  function staffWaiverScreen() {
    var lib = window.CrmWaivers;
    if (ui.waiverScreen === 'record') {
      var sig = (lib._state.signatures || []).filter(function (row) { return row.id === ui.waiverRecord; })[0];
      return lib.recordHtml(sig);
    }
    return lib.signingHtml(staffSignPlan());
  }

  function screen() {
    var ninja = gnScreen();
    if (ninja) return ninja;
    if (ui.waiverScreen && liveDesk()) return window.CrmWaiversLive.screen(staffWaiverCtx());
    if (ui.waiverScreen && window.CrmWaivers) return staffWaiverScreen();
    if (!tabAllowed(ui.tab)) return noAccessHtml(ui.tab);
    if (shiftDesk() && shiftDesk().owns(ui.tab)) return staffTabs() + shiftDesk().html(ui.tab);
    if (ui.tab === 'staff' && liveDesk()) return staffPage();
    if (ui.tab === 'waivers' && liveDesk()) return window.CrmWaiversLive.staffPage(staffWaiverCtx());
    if (ui.tab === 'waivers' && window.CrmWaivers) return window.CrmWaivers.staffPage(staffWaiverCtx());
    if (ui.partyScreen && ui.tab === 'today') return partyScreen();
    if (ui.tab === 'people') return people();
    if (ui.tab === 'memberships' && membershipsDesk()) return membershipsDesk().page(settingsCtx());
    if (ui.tab === 'schedule') return schedule();
    if (ui.tab === 'events') return eventsHome();
    if (ui.tab === 'private-lessons') return privateLessonsHome();
    if (ui.tab === 'shift') return myShift();
    if (ui.tab === 'money') {
      var mv = moneyViewNow();
      // Charges and refunds with no clear answer. Empty on a normal day, and in sample data.
      var checks = window.CrmPaymentChecks && mv !== 'payroll' ? window.CrmPaymentChecks.chargesHtml(moneyCtx()) : '';
      return moneyNav() + checks + (mv === 'doing' && window.CrmOwnerNumbers ? window.CrmOwnerNumbers.html(moneyCtx()) : mv === 'run' && window.CrmBillingRun ? window.CrmBillingRun.page(moneyCtx()) : mv === 'payroll' ? payrollView() : mv === 'transactions' ? (uiLib.dataMode() === 'live' && window.CrmTransactions ? window.CrmTransactions.page(moneyCtx()) : transactionsView()) : mv === 'tax' ? (window.CrmGrowth && window.CrmGrowth.taxReportHtml ? window.CrmGrowth.taxReportHtml(studioCtx()) : money()) : money());
    }
    if (ui.tab === 'inbox') return inbox();
    if (ui.tab === 'pos' && window.CrmPosDesk) return sideNow() === 'both' ? window.CrmPosDesk.page(posCtx()) : window.CrmSide.shopHtml(function () { return window.CrmPosDesk.page(posCtx()); }, sideCtx());
    if (ui.tab === 'floor' && window.CrmFloorDesk) return window.CrmFloorDesk.page(floorCtx());
    if (ui.tab === 'pulse' && window.CrmPulse) return window.CrmPulse.staffPage(pulseCtx());
    if (ui.tab === 'radar' && window.CrmRetentionRadar) return window.CrmRetentionRadar.page(radarCtx());
    if (ui.tab === 'family-requests' && window.CrmFamilyRequests) return window.CrmFamilyRequests.page(familyCtx());
    if (ui.tab === 'family-groups' && window.CrmFamilyGroups) return window.CrmFamilyGroups.page(familyGroupsCtx());
    if (ui.tab === 'referrals' && window.CrmReferrals) return window.CrmReferrals.page();
    if (ui.tab === 'prices' && window.CrmPriceSheet) return window.CrmPriceSheet.page(priceCtx());
    if (ui.tab === 'badges' && window.CrmBadges) return window.CrmBadges.page(priceCtx());
    if (ui.tab === 'lifelinks' && window.CrmLifeLinks) return window.CrmLifeLinks.page(priceCtx());
    return today();
  }

  function schoolChips() {
    return '<div class="chips school-strip" aria-label="School">' + previewSchools().map(function (row) {
      return '<button type="button" class="chip' + (schoolId() === row.id ? ' on' : '') + '" data-act="school" data-id="' + esc(row.id) + '">' + esc(row.name) + '</button>';
    }).join('') + '</div>';
  }

  function classesHere(date) {
    if (liveDesk()) {
      return (ui.liveSessions || []).filter(function (cls) {
        return inView(cls.locationId) && (!date || cls.date === date);
      });
    }
    var monday = rules.mondayOf(date || ui.day);
    return rules.classesForWeek(monday).concat(store.duplicated || []).filter(function (cls) {
      return inView(cls.locationId) && (!date || cls.date === date);
    });
  }

  function upcomingHere() {
    if (liveDesk()) {
      return (ui.liveSessions || []).filter(function (cls) {
        return inView(cls.locationId) && cls.date >= store.today && cls.status !== 'cancelled';
      }).sort(function (a, b) { return (a.date + a.time).localeCompare(b.date + b.time); });
    }
    var monday = rules.mondayOf(store.today);
    var rows = rules.classesForWeek(monday).concat(rules.classesForWeek(rules.addDays(monday, 7)), store.duplicated || []);
    return rows.filter(function (cls) {
      return inView(cls.locationId) && cls.date >= store.today;
    }).sort(function (a, b) { return (a.date + a.time).localeCompare(b.date + b.time); });
  }

  var DESK_PHASES = [
    ['daily', 'Daily'],
    ['weekly', 'Weekly'],
    ['monthly', 'Monthly'],
    ['cycle', 'Cycle'],
  ];

  function deskState() {
    if (!store.desk || typeof store.desk !== 'object') {
      store.desk = { initials: '', punch: null, history: [], done: {}, extras: [] };
    }
    store.desk.done = store.desk.done || {};
    store.desk.extras = store.desk.extras || [];
    store.desk.history = store.desk.history || [];
    store.desk.done[schoolId()] = store.desk.done[schoolId()] || {};
    return store.desk;
  }

  function stamp(iso) {
    if (!iso) return '';
    try {
      return new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/Chicago', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
      }).format(new Date(iso));
    } catch (err) { return iso; }
  }

  function payBounds(iso) {
    var parts = String(iso || store.today).split('-');
    var day = Number(parts[2]);
    if (day <= 15) return { start: parts[0] + '-' + parts[1] + '-01', end: parts[0] + '-' + parts[1] + '-15' };
    var last = new Date(Date.UTC(Number(parts[0]), Number(parts[1]), 0)).getUTCDate();
    return { start: parts[0] + '-' + parts[1] + '-16', end: parts[0] + '-' + parts[1] + '-' + String(last).padStart(2, '0') };
  }

  function elapsedMs(punch, now) {
    if (!punch || !punch.inAt) return 0;
    var end = punch.outAt ? Date.parse(punch.outAt) : now;
    var br = (Number(punch.breakMinutes) || 0) * 60000;
    if (punch.onBreak && punch.breakStartedAt) br += Math.max(0, now - Date.parse(punch.breakStartedAt));
    return Math.max(0, end - Date.parse(punch.inAt) - br);
  }

  function formatElapsed(ms) {
    var total = Math.floor(ms / 1000);
    var h = Math.floor(total / 3600);
    var m = Math.floor((total % 3600) / 60);
    var s = total % 60;
    function pad(n) { return (n < 10 ? '0' : '') + n; }
    return h + ':' + pad(m) + ':' + pad(s);
  }

  function chicagoDate(iso) {
    try {
      return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date(iso));
    } catch (err) { return String(iso || '').slice(0, 10); }
  }

  function hoursInPeriod() {
    var bounds = payBounds(store.today);
    return deskState().history.filter(function (row) {
      var date = row.date || chicagoDate(row.inAt);
      return date >= bounds.start && date <= bounds.end;
    });
  }

  function csvEscape(value) {
    var text = String(value == null ? '' : value);
    if (/[",\n]/.test(text)) return '"' + text.replace(/"/g, '""') + '"';
    return text;
  }

  function localPayrollCsv(rows) {
    var header = 'Date,Initials,School,Clock in,Clock out,Break minutes,Hours,Memo';
    var memo = 'Dry-run preview. QuickBooks was not updated.';
    var lines = rows.map(function (row) {
      var minutes = Math.round(elapsedMs(row, Date.parse(row.outAt)) / 60000);
      var hours = (minutes / 60).toFixed(2);
      return [row.date || chicagoDate(row.inAt), row.initials, uiLib.school(row.locationId).name, row.inAt, row.outAt, row.breakMinutes || 0, hours, memo].map(csvEscape).join(',');
    });
    return [header].concat(lines).join('\n') + '\n';
  }

  function downloadCsv(csv, filename) {
    var blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var link = document.createElement('a');
    link.href = url;
    link.download = filename || 'payroll-preview.csv';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  function todaySwitch(view) {
    function btn(id, label) {
      var on = view === id;
      return '<button type="button" role="tab" class="' + (on ? 'on' : '') + '" data-act="today-view" data-view="' + id + '" aria-selected="' + (on ? 'true' : 'false') + '">' + label + '</button>';
    }
    return '<div class="segment" role="tablist" aria-label="Today">' + btn('desk', 'Front Desk') +
      '<button type="button" role="tab" data-act="go-shift">Tasks</button></div>';
  }

  function sheetWhen(id) {
    if (id === 'weekly') return 'Week of ' + rules.prettyDate(rules.mondayOf(store.today));
    if (id === 'monthly') {
      var parts = String(store.today).split('-');
      var dt = new Date(Date.UTC(Number(parts[0]), Number(parts[1]) - 1, 1));
      return new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(dt);
    }
    if (id === 'cycle') {
      // Go Ninja does not follow the LVLUP cycles. Its list repeats every 8 weeks.
      var ninja = String(prodSchool()).indexOf('goninja') === 0;
      var week = window.CrmProductivity ? window.CrmProductivity.cycleWeekIndex(store.today, ninja ? 'goninja' : 'lvlup') : 0;
      if (ninja) return week ? 'week ' + week + ' of 8' : '';
      var cycle = window.CrmCycles.at(store.today);
      if (cycle.phase === 'break') return cycle.theme + ' · belt test done';
      return rules.cycleTheme(store.today) + (week ? ' · week ' + week + (cycle.weeksInCycle ? ' of ' + cycle.weeksInCycle : '') : '');
    }
    return rules.prettyDate(store.today);
  }

  function bottomNav() {
    var own = sideMenu('bottom');
    if (own != null) return own;
    var primary = BOTTOM.map(function (id) {
      return TABS.filter(function (tab) { return tab[0] === id; })[0];
    }).filter(Boolean);
    var moreOn = ui.moreOpen || (ui.partyScreen && ui.tab === 'today' && partyMenu('big')) || ui.tab === 'memberships' || ui.tab === 'badges' || ui.tab === 'lifelinks' || ui.tab === 'shift' || ui.tab === 'money' || ui.tab === 'inbox' || ui.tab === 'waivers' || ui.tab === 'floor' || ui.tab === 'pos' || ui.tab === 'pulse' || ui.tab === 'radar' || ui.tab === 'family-requests' || ui.tab === 'family-groups' || ui.tab === 'referrals' || ui.tab === 'prices' || ui.tab === 'private-lessons' || ui.tab === 'staff' || (shiftDesk() && shiftDesk().owns(ui.tab));
    return primary.map(function (tab) { return tabButton(tab, 'short'); }).join('') +
      '<button type="button" class="navbtn' + (moreOn ? ' on' : '') + '" data-act="more"' + (moreOn ? ' aria-current="page"' : '') + '>' +
      '<span class="nav-ico">' + uiLib.icon('grid') + (center() ? countBadge(center().badge(ui)) : '') + '</span><span>More</span></button>';
  }

  function moreSheet() {
    if (!ui.moreOpen) return '';
    if (sideNow() === 'goninja') return window.CrmSide.moreHtml(sideCtx());
    // Today and the class schedule are in the bar at the bottom. Every other row and group is here, as in the side menu.
    return '<div class="sheet more-sheet"><button type="button" class="sheet-back" data-act="more-off" aria-label="Close"></button><div class="panel" role="dialog" aria-label="More"><h2>More</h2><p class="lede">' + (liveDesk() ? (can('pos') && can('billing') && can('messaging') ? 'Sell something, check a failed card, or send a message.' : 'Every other page.') : 'Clock in, sell something, check a failed card, or send a message.') + '</p>' +
      (liveDesk() && can('messaging') ? '<button type="button" class="big" data-act="compose-open">New message</button>' : '') +
      menuHtml('big', ['today', 'schedule']) +
      (liveDesk() && canOpenSettings() ? '<button type="button" class="big' + (ui.tab === 'people' && ui.peopleView === 'settings' ? ' primary' : '') + '" data-act="people-view" data-view="settings">Settings</button>' : '') +
      (liveDesk() ? classicDashLink().replace('class="classic-dash"', 'class="big"') : '') + '</div></div>';
  }

  function cmdPages() {
    if (sideNow() === 'goninja') return window.CrmSide.findRows(sideCtx()).concat(scheduleFinds(), shiftOn() ? shiftDesk().finds() : []);
    var rows = [
      { kind: 'page', tab: 'today', title: 'Today', hint: 'Check in and today’s classes', hash: '#today' },
      { kind: 'page', tab: 'radar', title: 'Retention Radar', hint: 'Students who stopped coming', hash: '#radar' },
      { kind: 'page', tab: 'referrals', title: 'Referrals', hint: 'Who sent new families, and their free payments', hash: '#referrals' },
      { kind: 'page', tab: 'people', title: 'Members', hint: 'Students and families', hash: '#members' },
      { kind: 'page', tab: 'people', title: 'Legacy roster', hint: 'Levels and collars', hash: '#legacy' },
      { kind: 'page', tab: 'people', title: 'Leads', hint: 'New leads in the pipeline', hash: '#leads' },
      { kind: 'page', tab: 'people', title: 'Trials', hint: 'Booked and attended trials', hash: '#trials' },
      { kind: 'page', tab: 'schedule', title: 'Schedule', hint: 'This week’s classes', words: 'class cancel class calendar book', hash: '#schedule' },
      { kind: 'page', tab: 'events', title: 'Events', hint: 'Create a camp, a test, or a party', hash: '#events' },
      { kind: 'page', tab: 'private-lessons', title: 'Private Lessons', hint: 'Instructors and upcoming lesson slots', hash: '#private-lessons' },
      { kind: 'page', tab: 'shift', title: 'My Shift', hint: 'Clock in and today’s tasks', hash: '#shift' },
      { kind: 'page', tab: 'pos', title: 'Pro Shop', hint: 'Sell an item or another charge', hash: '#pos', pos: 'register' },
      { kind: 'page', tab: 'pos', title: 'Pro Shop orders', hint: 'Mark a pickup or something to order', hash: '#fulfillment', pos: 'fulfillment' },
      { kind: 'page', tab: 'floor', title: 'Door desk', hint: 'Who is at the door', hash: '#floor' },
      { kind: 'page', tab: 'floor', title: 'Payments to fix', hint: 'Failed payments, expired cards, card rescue, and tuition that waits for an answer', words: 'declined bounced past due owe', hash: '#failed-payments', floor: '#failed-payments' },
      { kind: 'page', tab: 'inbox', title: 'Messages', hint: 'Every text and email, in and out', hash: '#messages' },
      { kind: 'page', tab: 'money', title: 'Billing', hint: 'Payments and balances', hash: '#billing' },
      { kind: 'page', tab: 'pulse', title: 'Class feedback', hint: 'How class went', hash: '#pulse' },
    ];
    if (liveDesk()) {
      // The same rights as the menu. The words are what staff type when they do not know the page's name.
      moneyViews().forEach(function (view) {
        if (view[0] === 'transactions') rows.push({ kind: 'page', tab: 'money', title: 'Transactions', hint: 'Every payment, with refunds and receipts', words: 'refund receipt payment charge history', hash: '#transactions', money: 'transactions' });
        if (view[0] === 'tax') rows.push({ kind: 'page', tab: 'money', title: 'Sales tax', hint: 'Tax collected at each school, to file or export', words: 'tax export report file', hash: '#sales-tax', money: 'tax' });
      });
      rows = rows.filter(function (row) { return pageReady('tab', row.tab) && row.hash !== '#legacy' && tabAllowed(row.tab) && (!row.floor || can('billing')); });
      rows.push({ kind: 'clock', title: 'Clock in or out', hint: 'Opens the staff time clock' });
      rows = rows.concat(scheduleFinds());
      if (shiftOn()) rows = rows.concat(shiftDesk().finds());
    }
    if (tabAllowed('family-groups')) rows.push({ kind: 'page', tab: 'family-groups', title: 'Families to group', hint: 'One family on separate accounts', words: 'household merge siblings duplicate', hash: '#families-to-group' });
    if (tabAllowed('badges')) rows.push({ kind: 'page', tab: 'badges', title: 'Badges', hint: 'A student’s badges, and give a character badge', words: 'badge achievement award respect leadership perseverance helping', hash: '#badges' });
    if (tabAllowed('lifelinks')) rows.push({ kind: 'page', tab: 'lifelinks', title: 'LifeLinks', hint: 'Nominations to review, and clips to hand out', words: 'lifelink life link nomination nominate clip belt community home school work tourney', hash: '#lifelinks' });
    if (tabAllowed('prices')) rows.push({ kind: 'page', tab: 'prices', title: 'Price sheet', hint: 'What memberships, upgrades and fees cost', words: 'price cost how much tuition upgrade fee discount', hash: '#prices' });
    if (myTabs().some(function (tab) { return tab[0] === 'memberships'; })) rows.push({ kind: 'page', tab: 'memberships', title: 'Memberships', hint: 'Prices for sale, and who is on each', words: 'price plan tuition', hash: '#memberships' });
    if (partyMenu('railbtn')) rows.push({ kind: 'page', tab: 'today', title: 'Parties', hint: 'Go Ninja birthday parties and their times', words: 'party book', hash: '#parties' });
    if (seesDoing()) rows.push({ kind: 'page', tab: 'money', title: 'How we are doing', hint: 'Money and students, against last month and last year', words: 'revenue numbers compare month year joined left', hash: '#doing', money: 'doing' });
    if (seesMoney()) rows.push({ kind: 'page', tab: 'money', title: 'Billing run', hint: 'Who gets charged next, and what needs a decision', words: 'tuition autopay charge draft', hash: '#billing-run', money: 'run' });
    if (canOpenSettings()) {
      rows.push({ kind: 'page', tab: 'people', title: 'Settings', hint: 'Staff access, schools, and each school’s settings', hash: '#settings', settings: true });
    }
    return rows;
  }

  var FIND_FIRST = 8; // rows shown before "Show all"

  /** Find looks at every school this login may see. The school picker does not hide a student. */
  function maySeeSchool(id) { return !id || !ui.allowedSchools || !ui.allowedSchools.length || ui.allowedSchools.indexOf(id) >= 0; }

  function findWords(row) {
    var place = uiLib.school(row.locationId);
    // The parent comes early: two students with one name are told apart by it, and a phone cuts off the end of a long line.
    // One person who asked at more than one school is one row, and the row says where else.
    var also = (row.alsoAt || []).map(function (id) { return (uiLib.school(id) || {}).name; }).filter(Boolean);
    var where = place && place.name ? place.name + (also.length ? ', also a lead at ' + also.join(' and ') : '') : '';
    return [row.age != null && row.age !== '' ? 'Age ' + row.age : '', row.parent ? 'Parent ' + row.parent : '', row.belt && row.belt !== 'Member' ? row.belt : '', where].filter(Boolean).join(' · ');
  }

  /** Students and leads for what is typed. The loaded roster answers at once. The server then
   * adds age, a parent's name, leads, canceled students, and people at the login's other schools. */
  function findPeople(q) {
    var hits = searchRows(findSearch());
    var people = roster().filter(function (row) {
      if (!row || row.role === 'parent') return false;
      if (liveDesk() && !maySeeSchool(memberSchoolId(row))) return false;
      if (!inSide(memberSchoolId(row))) return false;
      return memberMatchesQuery(row, q);
    }).map(function (row) {
      return { kind: 'member', id: row.id, title: memberNameParts(row).name || 'Student', belt: row.belt || '', locationId: memberSchoolId(row), parent: row.guardianName || '', status: row.status || '', far: nameFar(row, q) };
    }).sort(function (a, b) { return a.far - b.far; });
    // "Madison" is a child first. Everybody at East Madison comes after the ones the server knows.
    var onlySchool = people.filter(function (row) { return row.far === ONLY_SCHOOL; });
    people = people.filter(function (row) { return row.far !== ONLY_SCHOOL; }).slice(0, 25);
    hits.forEach(function (hit) {
      var known = people.filter(function (row) { return row.id === hit.id; })[0];
      if (known) { known.age = hit.age; known.parent = hit.parent || known.parent; if (hit.belt) known.belt = hit.belt; known.status = hit.status || known.status; }
      else if (people.length < 25) people.push(hit);
    });
    onlySchool.forEach(function (row) { if (people.length < 25 && !people.some(function (one) { return one.id === row.id; })) people.push(row); });
    people.forEach(function (row) { row.hint = findWords(row); });
    return people;
  }

  function cmdResults() {
    var q = (ui.cmdQuery || '').trim().toLowerCase();
    var pages = cmdPages().filter(function (row) {
      if (!q) return row.menu || row.kind === 'clock' || row.kind === 'staffsched' || row.hash === '#today' || row.hash === '#members' || row.hash === '#pos' || row.hash === '#shift' || row.hash === '#failed-payments' || row.hash === '#settings';
      // Every typed word starts a word of the page, so "riv" is a name and not Private Lessons.
      var words = (row.title + ' ' + row.hint + ' ' + (row.words || '')).toLowerCase().split(/[^a-z0-9]+/);
      return q.split(/\s+/).every(function (typed) { return words.some(function (word) { return word.indexOf(typed) === 0; }); });
    });
    var people = [];
    if (q) {
      ensureLiveMembers();
      people = findPeople(q);
      var count = people.length;
      if (count > FIND_FIRST && !ui.cmdAll) people = people.slice(0, FIND_FIRST).concat([{ kind: 'more', title: 'Show all ' + (count >= 25 ? 'matches' : count), hint: count >= 25 ? 'The first 25. Type more of the name to narrow it down.' : '' }]);
    }
    // A Go Ninja child is checked in on the list of the day. Find opens that list, at the child.
    if (sideNow() === 'goninja' && q) {
      people = window.CrmSide.findKids(q, sideCtx(), uiLib.api).concat(people);
    }
    var all = people.concat(pages);
    if (ui.cmdActive >= all.length) ui.cmdActive = 0;
    if (ui.cmdActive < 0) ui.cmdActive = 0;
    return all;
  }

  /** Nothing for an active student, so the line stays short. */
  function statusBit(status) {
    if (!status || status === 'active' || status === 'Active') return '';
    return ' · ' + ({ hold: 'on hold', cancelled: sideNow() === 'goninja' ? 'left' : 'canceled', past_due: 'past due' }[status] || String(status).replace('_', ' '));
  }

  function findBadge(row) {
    if (row.kind === 'lead') return '<span class="badge">Lead</span>';
    // Go Ninja sells sessions: a child left, nobody canceled.
    var gone = sideNow() === 'goninja' ? 'Left' : 'Canceled';
    var word = { hold: 'On hold', cancelled: gone, inactive: gone, past_due: 'Past due', trial: 'Trial' }[row.status];
    return word ? '<span class="badge">' + word + '</span>' : '';
  }

  /** One row of Find. A tap or Enter opens it. Checking in is its own button, so a search never checks anyone in. */
  function findRow(row, index) {
    var on = index === ui.cmdActive;
    var open = '<button type="button" id="cmd-row-' + index + '" class="cmd-hit' + (on ? ' on' : '') + '" data-act="cmd-go" data-kind="' + esc(row.kind) + '" data-id="' + esc(row.id || '') + '" data-tab="' + esc(row.tab || '') + '" data-hash="' + esc(row.hash || '') + '" data-pos="' + esc(row.pos || '') + '" data-floor="' + esc(row.floor || '') + '" data-money="' + esc(row.money || '') + '" data-settings="' + (row.settings ? '1' : '') + '" role="option" aria-selected="' + (on ? 'true' : 'false') + '"><strong>' + (row.kind === 'member' || row.kind === 'lead' ? '<span>' + esc(row.title) + '</span> ' + findBadge(row) : esc(row.title)) + '</strong>' + (row.hint ? '<span class="meta">' + esc(row.hint) + '</span>' : '') + '</button>';
    if (row.kind === 'lead' || (row.kind === 'member' && (row.status === 'cancelled' || row.status === 'inactive'))) return '<div class="cmd-person">' + open + '</div>';
    if (row.kind !== 'member') return open;
    // After School and camps have their own Check in, on the list of the day.
    if (sideNow() === 'goninja' || (liveDesk() && window.CrmSide && window.CrmSide.sides() && /^goninja/.test(row.locationId || ''))) return '<div class="cmd-person">' + open + '</div>';
    var button = liveDesk() && window.CrmCheckIn ? window.CrmCheckIn.buttonHtml(esc, { id: row.id, name: row.title, school: row.locationId })
      : '<button type="button" class="chip" data-act="cmd-checkin" data-id="' + esc(row.id) + '">Check in</button>';
    return '<div class="cmd-person">' + open + button + '</div>';
  }

  function cmdPalette() {
    if (!ui.cmdOpen) return '';
    var rows = cmdResults();
    var asked = findSearch().state;
    var looking = asked === 'loading';
    var list = rows.length ? rows.map(findRow).join('')
      : looking ? '<p class="quiet">Looking…</p>'
      : liveDesk() && (ui.cmdQuery || '').trim() && (ui.liveMembersState === 'error' || asked === 'error') ? ''
      : '<p class="empty-state"><strong>Nothing matches.</strong> ' + (liveDesk() ? 'Try the last name, a parent’s name, or a phone number.' : 'Try a first name, or a page like Schedule or Pro Shop.') + '</p>';
    // A failed roster or search is not "nothing matches". Say so, and offer the retry. It goes under rows that are already there, so they stay where they are.
    var rosterFailed = (ui.cmdQuery || '').trim() && liveDesk() && ui.liveMembersState === 'error' ? liveRosterStatusHtml()
      : asked === 'error' ? '<p class="info-error" role="alert">The search did not load, so some people may be missing. <button type="button" class="textbtn" data-act="cmd-again">Try again</button></p>' : '';
    var ninja = sideNow() === 'goninja';
    if (ninja && (ui.cmdQuery || '').trim()) rosterFailed += window.CrmSide.findNote(sideCtx());
    return '<div class="cmd-layer"><button type="button" class="cmd-back" data-act="cmd-close" aria-label="Close search"></button><div class="cmd-panel" role="dialog" aria-modal="true" aria-label="Search"><div class="cmd-top"><label for="cmd-q">' + (ninja ? 'Find a child, a family or a page' : 'Find a student or a page') + '</label><button type="button" class="textbtn" data-act="cmd-close">Close</button></div><input id="cmd-q" value="' + esc(ui.cmdQuery || '') + '" placeholder="' + (liveDesk() ? 'Name, phone, or page' : 'Riley, Schedule, Pro Shop') + '" autocomplete="off" role="combobox" aria-expanded="true" aria-autocomplete="list" aria-controls="cmd-list" aria-activedescendant="cmd-row-' + (ui.cmdActive || 0) + '">' + (rows.length ? '' : rosterFailed) + '<div class="cmd-list" id="cmd-list" role="listbox" aria-label="Results">' + list + '</div>' + (rows.length ? rosterFailed : '') + '<p class="meta cmd-hint">Enter opens the student. Esc closes.</p></div></div>';
  }

  /** From Find, the student opens over the page you are on, so Back returns to it. */
  function goMember(id) {
    ui.cmdOpen = false;
    ui.profileScreen = '';
    openMember(id);
  }

  function goFound(id) {
    ui.cmdOpen = false;
    window.CrmGoNinjaHome.openFound(gnCtx(), id);
  }

  /** A lead opens as its own profile, over the page that is there. Sample data has none, so there it opens in the list. */
  function goLead(id, lead) {
    var hit = lead || searchHit(id);
    ui.foundLead = hit ? { kind: 'lead', id: hit.id, name: hit.name, guardianName: hit.parent, childAge: hit.age, locationId: hit.locationId, pipelineStatus: hit.status } : null;
    if (leadDesk()) { ui.profileScreen = ''; openLead(id, hit ? { name: hit.name, parent: hit.parent, locationId: hit.locationId } : null); return; }
    openMemberStage(hit && hit.status && hit.status !== 'new' ? 'trials' : 'leads');
    ui.leadPick = id;
    render();
  }

  function goClock() {
    ui.cmdOpen = false;
    render();
    window.open(shiftOn() ? shiftDesk().CLOCK : window.CrmLivePages.clockUrl, '_blank', 'noopener');
  }

  function goStaffSchedule() {
    ui.cmdOpen = false;
    render();
    window.open(window.CrmLivePages.scheduleUrl, '_blank', 'noopener');
  }

  function openPartyBoard() {
    ui.moreOpen = false;
    ui.drawer = '';
    ui.waiverScreen = '';
    ui.classOpen = '';
    partyDesk().open();
    go('#parties');
    window.scrollTo(0, 0);
  }

  function openFind() {
    ui.cmdOpen = true;
    ui.cmdQuery = '';
    ui.cmdActive = 0;
    ui.cmdAll = false;
    ensureLiveMembers();
    ui.holdScroll = true;
    render();
    focusFind();
  }

  function focusFind() {
    var box = document.getElementById('cmd-q');
    if (!box || !box.focus) return;
    box.focus();
    try { box.setSelectionRange(box.value.length, box.value.length); } catch (err) { /* older browsers */ }
  }

  /** The row the arrow keys are on, when the list is longer than its box. */
  function seeActive() {
    var row = document.querySelector('.cmd-hit.on');
    if (row && row.scrollIntoView) row.scrollIntoView({ block: 'nearest' });
  }

  function showAllFound() {
    ui.cmdAll = true;
    ui.holdScroll = true;
    render();
    focusFind();
  }

  function goPage(item) {
    ui.cmdOpen = false;
    ui.moreOpen = false;
    ui.partyScreen = '';
    if (item.hash === '#parties' && partyDesk()) { ui.tab = 'today'; ui.partyScreen = 'list'; openPartyBoard(); render(); return; }
    ui.drawer = '';
    ui.profileScreen = '';
    ui.waiverScreen = '';
    if (item.settings) {
      if (!canOpenSettings()) {
        toast('ok', 'Settings are for administrators.');
        return;
      }
      ui.tab = 'people';
      ui.peopleView = 'settings';
      if (settingsDesk()) settingsDesk().open(ui); else pullAdmin();
      go('#settings');
      render();
      return;
    }
    if (item.hash === '#leads' || item.hash === '#trials') {
      openMemberStage(item.hash === '#trials' ? 'trials' : 'leads');
      return;
    }
    ui.tab = item.tab || 'today';
    ui.gnOpen = '';
    if (ui.tab === 'memberships' && membershipsDesk()) membershipsDesk().open(ui);
    if (ui.tab === 'people') ui.peopleView = item.hash === '#legacy' ? 'legacy' : item.hash === '#cancels' ? 'cancels' : 'members';
    if (item.pos && window.CrmPosDesk) window.CrmPosDesk.openTab(item.pos);
    if (item.floor && window.CrmFloorDesk) window.CrmFloorDesk.openHash(item.floor);
    if (item.floor && window.CrmFailedDesk) window.CrmFailedDesk.reload();
    if (item.floor && window.CrmSplitUnpaid) window.CrmSplitUnpaid.reload();
    if (item.tab === 'money') {
      ui.moneyView = item.money || 'billing';
      if (window.CrmBillingRun) window.CrmBillingRun.reload();
      if (window.CrmSplitUnpaid) window.CrmSplitUnpaid.reload();
    }
    if (ui.tab === 'pulse' && window.CrmPulse) window.CrmPulse.openHash('#pulse');
    if (item.hash) go(item.hash);
    render();
  }

  function shiftShortcuts() {
    var punch = deskState().punch;
    var clocked = punch && !punch.outAt;
    var detail = clocked ? formatElapsed(elapsedMs(punch, Date.now())) : 'Start your shift';
    return '<div class="shift-jumps">' +
      '<button type="button" class="jump-chip" data-act="go-shift" data-focus="clock"><span>' + (clocked ? 'On the clock' : 'Clock in') + '</span><strong' + (clocked ? ' id="shift-elapsed"' : '') + '>' + esc(detail) + '</strong></button>' +
      '<button type="button" class="jump-chip" data-act="go-shift" data-min="20" data-focus="time"><span>I have time</span><strong>I have 20 min</strong></button></div>';
  }

  function currentStaff() {
    var lib = window.CrmProductivity;
    var state = ensureProductivity();
    if (!lib || !state) return null;
    return lib.staffById(state.staffId) || lib.STAFF[0];
  }

  function chicagoMinutesNow() {
    try {
      var parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date());
      var hour = 0;
      var minute = 0;
      parts.forEach(function (part) {
        if (part.type === 'hour') hour = Number(part.value);
        if (part.type === 'minute') minute = Number(part.value);
      });
      return hour * 60 + minute;
    } catch (err) { return 14 * 60; }
  }

  var TEACHES = {
    'st-alex': ['Mini Tigers', 'Tigers'],
    'st-ellis': ['Intermediate', 'Adult class'],
    'st-harper': ['Junior Ninjas', 'Obstacle Ninjas'],
  };

  function assignedClassMinutes(person, date, fromMin, toMin) {
    var titles = TEACHES[person.id] || [];
    if (!titles.length) return 0;
    var rows = rules.classesForWeek(rules.mondayOf(date)).filter(function (cls) {
      return cls.date === date && cls.locationId === person.school && titles.indexOf(cls.title) >= 0;
    });
    var total = 0;
    rows.forEach(function (cls) {
      var start = rules.minutesOf(cls.time);
      var end = start + (cls.dur || 50);
      var overlap = Math.min(end, toMin) - Math.max(start, fromMin);
      if (overlap > 0) total += overlap;
    });
    return total;
  }

  function suggestedFor(person, punch) {
    var shift = rules.sampleStaffShifts(store.today).filter(function (row) {
      return row.staffId === person.id && row.date === store.today;
    })[0];
    if (!shift) return { minutes: 20, note: 'No shift today. Pick how long you have.' };
    var start = rules.minutesOf(shift.start);
    var end = rules.minutesOf(shift.end);
    var nowMin = chicagoMinutesNow();
    var clocked = punch && !punch.outAt && String(punch.initials || '').toUpperCase() === person.initials;
    var from = start;
    if (clocked && chicagoDate(punch.inAt) === store.today) {
      // An open punch means the shift is still going, even after the scheduled end.
      if (nowMin >= end) return { minutes: 20, note: 'You are still clocked in. Pick a block for the time you have.' };
      from = Math.max(start, nowMin);
    }
    var teach = assignedClassMinutes(person, store.today, from, end);
    var open = Math.max(0, (end - from) - teach);
    if (open < 5) return { minutes: 20, note: 'Little time left after classes. Pick a block if you are staying.' };
    var minutes = Math.min(480, Math.max(5, Math.round(open)));
    var note = (clocked ? minutes + ' minutes left after your classes.' : minutes + ' minutes on this shift after your classes.');
    return { minutes: minutes, note: note };
  }

  function taskChecked(task) {
    var lib = window.CrmProductivity;
    var state = ensureProductivity();
    var person = currentStaff();
    if (!lib || !state || !person || !task) return null;
    var key = lib.claimKey(person.id, task.id, lib.periodKey(task, store.today));
    if (state.claims && state.claims[key]) return state.claims[key];
    return deskState().done[schoolId()] && deskState().done[schoolId()][task.id] || null;
  }

  function sheetRows(active) {
    var lib = window.CrmProductivity;
    var person = currentStaff();
    if (!lib || !person) return [];
    return lib.TASKS.filter(function (task) {
      if ((task.list || task.phase) !== active) return false;
      if (!lib.taskVisible(task, person.role, prodSchool())) return false;
      if (!lib.scheduledOn(task, store.today)) return false;
      return true;
    });
  }

  function sheetHtml() {
    var lib = window.CrmProductivity;
    var active = DESK_PHASES.some(function (phase) { return phase[0] === ui.taskSheet; }) ? ui.taskSheet : 'daily';
    var chips = DESK_PHASES.map(function (phase) {
      var on = phase[0] === active;
      return '<button type="button" class="chip' + (on ? ' on' : '') + '" data-act="task-sheet" data-sheet="' + phase[0] + '" aria-pressed="' + (on ? 'true' : 'false') + '">' + esc(phase[1]) + '</button>';
    }).join('');
    var phase = DESK_PHASES.filter(function (row) { return row[0] === active; })[0];
    var list = sheetRows(phase[0]);
    var done = list.filter(function (task) { return taskChecked(task); }).length;
    var width = list.length ? Math.round((done / list.length) * 100) : 0;
    var rows = list.length ? list.map(function (task) {
      var mark = taskChecked(task);
      var chip = lib ? '<span class="cat-chip cat-' + esc(task.category || 'other') + '">' + esc(lib.categoryLabel(task.category)) + '</span>' : '';
      var detail = mark ? (taskCredit(task.id) || 'Done') : (task.minutes + ' min');
      return '<button type="button" class="rowbtn task-row' + (mark ? ' on' : '') + '" data-act="task-toggle" data-id="' + esc(task.id) + '"><span class="box" aria-hidden="true"></span><span><strong>' + esc(task.title) + '</strong> ' + chip +
        '<span class="meta">' + esc(detail) + '</span></span></button>';
    }).join('') : '<p class="quiet">Nothing on this sheet for this school today.</p>';
    return '<section id="task-sheets"><h2>Daily, Weekly, Monthly, and Cycle</h2><p class="meta">Same lists as the staff dashboard. A check here also clears it from the time plan.</p>' +
      '<div class="chips" role="group" aria-label="Task sheet">' + chips + '</div><h3>' + esc(phase[1]) + ' · ' + esc(sheetWhen(phase[0])) + '</h3><p class="meta">' + done + ' of ' + list.length + ' complete</p><div class="bar" aria-hidden="true"><span style="width:' + width + '%"></span></div>' +
      rows + '</section>';
  }

  function logStudents() {
    return deskPeople().filter(function (row) { return row.role !== 'parent'; }).slice(0, 12);
  }

  function logForm() {
    var lib = window.CrmProductivity;
    if (!lib) return '';
    var cats = lib.LOG_CATEGORIES.map(function (row) {
      var on = ui.logCategory === row.id;
      return '<button type="button" class="chip' + (on ? ' on' : '') + '" data-act="log-cat" data-id="' + esc(row.id) + '" aria-pressed="' + (on ? 'true' : 'false') + '">' + esc(row.label) + '</button>';
    }).join('');
    var mins = [5, 10, 15, 30, 60].map(function (n) {
      var on = ui.logMinutes === n;
      return '<button type="button" class="time-pick' + (on ? ' on' : '') + '" data-act="log-min" data-min="' + n + '" aria-pressed="' + (on ? 'true' : 'false') + '">' + n + ' min</button>';
    }).join('');
    var students = '<option value="">No student</option>' + logStudents().map(function (row) {
      return '<option value="' + esc(row.id) + '"' + (ui.logStudent === row.id ? ' selected' : '') + '>' + esc(row.first + ' ' + row.last) + '</option>';
    }).join('');
    var follow = ui.logCategory === 'repair'
      ? '<label class="checkline"><input id="log-follow" type="checkbox"> Flag a follow-up for the manager</label>'
      : '';
    return '<section class="card" id="log-work"><p class="prod-kicker">Log what I did</p><h2>Already on it?</h2><p class="meta">Record work you chose yourself. Drafts stay on this device. Nothing is sent.</p>' +
      '<div class="chips" role="group" aria-label="Category">' + cats + '</div>' +
      '<label>What I did<input id="log-desc" placeholder="Taught a booster lesson" autocomplete="off" value="' + esc(ui.logDesc) + '"></label>' +
      '<div class="time-picks" role="group" aria-label="Minutes spent">' + mins + '</div>' +
      '<div class="time-custom"><label>Custom minutes<input id="log-custom" inputmode="numeric" placeholder="25" autocomplete="off"></label></div>' +
      '<label>Student, if this was a lesson or outreach<select id="log-student">' + students + '</select></label>' +
      '<label>Note, optional<textarea id="log-note" placeholder="Fixed the lobby door closer">' + esc(ui.logNote) + '</textarea></label>' +
      follow +
      '<button type="button" class="big primary" data-act="log-save">Log it</button></section>';
  }

  function doneToday() {
    var lib = window.CrmProductivity;
    var state = ensureProductivity();
    var person = currentStaff();
    if (!lib || !state || !person) return '';
    var awards = (state.awards || []).filter(function (row) { return row.staffId === person.id && row.onDate === store.today; });
    var logs = (state.logs || []).filter(function (row) { return row.staffId === person.id && row.onDate === store.today && row.status !== 'rejected'; });
    var items = awards.map(function (row) {
      var task = lib.taskById(row.taskId);
      var title = task ? task.title : row.taskId;
      var cat = task ? task.category : 'other';
      return '<div class="card done-row"><strong>' + esc(title) + '</strong> <span class="cat-chip cat-' + esc(cat) + '">' + esc(lib.categoryLabel(cat)) + '</span><div class="meta">Checklist · +' + row.points + ' pts</div></div>';
    }).concat(logs.map(function (row) {
      var who = row.studentName ? ' · ' + row.studentName : '';
      var review = row.status === 'approved' ? 'Approved' : row.status === 'adjusted' ? 'Adjusted' : 'Needs review';
      return '<div class="card done-row"><strong>' + esc(row.title) + '</strong> <span class="cat-chip cat-' + esc(row.category) + '">' + esc(logCategoryLabel(row.category)) + '</span><div class="meta">' + row.minutes + ' min' + esc(who) + ' · +' + row.points + ' pts · ' + esc(review) + '</div></div>';
    })).join('');
    return '<section id="done-today"><h2>Done today</h2>' + (items || '<p class="quiet">Nothing logged yet today.</p>') + '</section>';
  }

  function logCategoryLabel(id) {
    var lib = window.CrmProductivity;
    var row = lib && lib.LOG_CATEGORIES.filter(function (item) { return item.id === id; })[0];
    return row ? row.label : id;
  }

  function reviewBlock() {
    var lib = window.CrmProductivity;
    var person = currentStaff();
    if (!lib || !person || !lib.seesTeam(person.role)) return '';
    var state = ensureProductivity();
    var open = ui.reviewLogs;
    var logs = (state.logs || []).filter(function (row) { return row.onDate === store.today; });
    var follow = (state.logs || []).filter(function (row) { return row.followUp && row.followUp.open; });
    var list = open ? logs.map(function (row) {
      var person = lib.staffById(row.staffId);
      var editing = ui.logEdit === row.id;
      var edit = editing
        ? '<div class="time-picks">' + [5, 10, 15, 30, 60].map(function (n) {
          return '<button type="button" class="time-pick" data-act="log-adjust" data-id="' + esc(row.id) + '" data-min="' + n + '">' + n + '</button>';
        }).join('') + '</div>'
        : '';
      return '<div class="card"><strong>' + esc(row.title) + '</strong><div class="meta">' + esc((person ? person.name : 'Staff') + ' · ' + logCategoryLabel(row.category) + ' · ' + row.minutes + ' min · +' + row.points + ' pts · ' + row.status) + '</div>' +
        (row.note ? '<p>' + esc(row.note) + '</p>' : '') + edit +
        '<div class="event-actions"><button type="button" class="big" data-act="log-approve" data-id="' + esc(row.id) + '">Approve</button>' +
        '<button type="button" class="big" data-act="log-edit" data-id="' + esc(row.id) + '">Adjust</button>' +
        '<button type="button" class="big" data-act="log-reject" data-id="' + esc(row.id) + '">Reject</button></div></div>';
    }).join('') : '';
    var flags = follow.map(function (row) {
      var person = lib.staffById(row.staffId);
      return '<div class="card"><strong>Follow-up · ' + esc(row.title) + '</strong><div class="meta">' + esc((person ? person.name : 'Staff') + ' · flagged for a manager') + '</div>' +
        '<button type="button" class="big" data-act="log-follow-done" data-id="' + esc(row.id) + '">Mark the follow-up done</button></div>';
    }).join('');
    return '<section id="log-review"><h2>Review logged work</h2><p class="meta">Managers can approve, adjust, or reject a log so the points stay honest.</p>' +
      '<button type="button" class="big' + (open ? ' primary' : '') + '" data-act="review-toggle" aria-pressed="' + (open ? 'true' : 'false') + '">' + (open ? 'Hide the review list' : 'Review logged work') + '</button>' +
      list + (flags ? '<h3>Repair follow-ups</h3>' + flags : '') + '</section>';
  }

  function teamTimeHtml() {
    var lib = window.CrmProductivity;
    var person = currentStaff();
    var state = ensureProductivity();
    if (!lib || !person || !lib.seesTeam(person.role)) return '';
    var punch = deskState().punch;
    var split = { outreach: 0, upgrades: 0, cleaning: 0, social: 0, other: 0 };
    var total = 0;
    var names = [];
    lib.STAFF.forEach(function (row) {
      var shift = rules.sampleStaffShifts(store.today).filter(function (item) {
        return item.staffId === row.id && item.date === store.today;
      })[0];
      var onClock = punch && !punch.outAt && String(punch.initials || '').toUpperCase() === row.initials;
      if (!shift && !onClock) return;
      var sug = suggestedFor(row, onClock ? punch : null);
      total += sug.minutes;
      names.push(row.name.split(' ')[0] + (onClock ? ' on the clock' : ' scheduled'));
      var plan = lib.recommend({
        tasks: lib.TASKS,
        role: row.role,
        school: row.school,
        minutes: sug.minutes,
        onDate: store.today,
        skip: lib.skipFor(state, row.id),
      });
      plan.tasks.forEach(function (task) {
        var key = task.category === 'outreach' || task.category === 'upgrades' || task.category === 'cleaning' || task.category === 'social' ? task.category : 'other';
        split[key] += task.minutes;
      });
    });
    var bars = ['outreach', 'upgrades', 'cleaning', 'social', 'other'].map(function (key) {
      var width = total ? Math.max(0, Math.min(100, Math.round((split[key] / total) * 100))) : 0;
      return '<div class="prod-week"><div class="prod-week-top"><span>' + esc(lib.categoryLabel(key)) + '</span><span class="prod-pts">' + split[key] + ' min</span></div><div class="bar" aria-hidden="true"><span style="width:' + width + '%"></span></div></div>';
    }).join('');
    return '<section class="card" id="team-time"><p class="prod-kicker">Team time today</p><h2>' + total + ' minutes available</h2><p class="meta">' + esc(names.join(' · ') || 'No one is scheduled today.') + '. Sample shifts only.</p>' + bars + '</section>';
  }

  function ownerQueue() {
    var lib = window.CrmProductivity;
    var person = currentStaff();
    if (!lib || !person || !lib.seesTeam(person.role)) return '';
    var school = prodSchool();
    var rows = lib.TASKS.filter(function (task) {
      if (task.category !== 'owner') return false;
      if (task.brand && task.brand !== lib.brandOf(school)) return false;
      if (task.school && task.school !== school) return false;
      return lib.scheduledOn(task, store.today);
    });
    // Cycle copies of the same task (one per week) stay on the sheet until the
    // cycle ends. The owner queue shows each title once, keeping the latest week.
    var byTitle = {};
    rows.forEach(function (task) {
      var key = String(task.title || task.id).trim().toLowerCase();
      var prev = byTitle[key];
      if (!prev || (Number(task.cycleWeek) || 0) >= (Number(prev.cycleWeek) || 0)) byTitle[key] = task;
    });
    rows = Object.keys(byTitle).map(function (key) { return byTitle[key]; });
    var list = rows.length ? rows.map(function (task) {
      var kind = task.ownerKind === 'data' ? 'Data entry' : task.ownerKind === 'ordering' ? 'Ordering' : task.ownerKind === 'campaign' ? 'Campaign' : task.ownerKind === 'billing' ? 'Billing' : task.ownerKind === 'executive' ? 'Executive' : 'Report';
      return '<div class="card"><strong>' + esc(task.title) + '</strong><div class="meta">' + esc(kind + ' · ' + task.list + ' · ' + task.minutes + ' min · handled by executives or automation') + '</div></div>';
    }).join('') : '<p class="quiet">Nothing in that queue for this school today.</p>';
    return '<section id="owner-queue"><h2>Owner / Grok Bot</h2><p class="meta">Billing, reports, data entry, ordering, and campaigns. Instructors do not see this list.</p>' + list + '</section>';
  }

  function myShiftsHtml() {
    var lib = window.CrmProductivity;
    var person = currentStaff();
    if (!person) return '';
    var mine = {};
    rules.sampleStaffShifts(store.today).forEach(function (row) {
      if (row.staffId === person.id) mine[row.date] = row;
    });
    var html = '';
    var i;
    for (i = 0; i < 7; i++) {
      var date = rules.addDays(store.today, i);
      var shift = mine[date];
      if (!shift) html += '<div class="card shift-day off"><strong>' + esc(rules.prettyDate(date)) + '</strong><div class="meta">Off</div></div>';
      else html += '<div class="card shift-day"><strong>' + esc(rules.prettyDate(date)) + '</strong><div>' + esc(uiLib.school(shift.locationId).name) + '</div><div class="meta">' + esc(rules.prettyTime(shift.start) + ' – ' + rules.prettyTime(shift.end) + ' · ' + shift.role) + '</div></div>';
    }
    return '<section id="my-shifts"><h2>My shifts this week</h2><p class="meta">' + esc(person.name) + ' · next 7 days. Sample shifts inside LVLUP hours.</p>' + html + '</section>';
  }

  function payPeriodHtml() {
    var bounds = payBounds(store.today);
    var hours = hoursInPeriod();
    var hourList = hours.length ? hours.map(function (row) {
      var minutes = Math.round(elapsedMs(row, Date.parse(row.outAt)) / 60000);
      return '<div class="card"><strong>' + esc(row.initials) + ' · ' + esc(uiLib.school(row.locationId).name) + '</strong><div class="meta">' + esc(rules.prettyDate(row.date || chicagoDate(row.inAt))) + ' · ' + (minutes / 60).toFixed(2) + ' hours · break ' + esc(row.breakMinutes || 0) + ' min</div></div>';
    }).join('') : '<p class="quiet">No finished shifts in this pay period yet.</p>';
    return '<h2>This pay period</h2><p class="meta">' + esc(rules.prettyDate(bounds.start) + ' – ' + rules.prettyDate(bounds.end)) + '. The file is a preview. QuickBooks is not updated.</p>' + hourList +
      '<button type="button" class="big" data-act="payroll">Export Payroll CSV (QuickBooks-ready preview)</button>';
  }

  function myShift() {
    var person = currentStaff();
    var punch = deskState().punch;
    var clocked = punch && !punch.outAt;
    var elapsed = formatElapsed(elapsedMs(punch, Date.now()));
    var where = uiLib.school(prodSchool()).name;
    var suggestion = person ? suggestedFor(person, punch) : { minutes: 20, note: '' };
    var state = ensureProductivity();
    if (state && !state.minutesTouched) state.minutes = suggestion.minutes;
    var clock = '<div class="card clock-card" id="my-shift-clock"><div class="meta">' + (clocked ? (punch.onBreak ? 'On break' : 'On the clock') : 'Not clocked in') + ' · ' + esc(where) + '</div>' +
      '<div class="timer" id="shift-elapsed">' + esc(elapsed) + '</div>' +
      '<label>Your initials<input id="desk-initials" maxlength="4" autocomplete="off" value="' + esc(deskState().initials || '') + '" placeholder="AM"></label>' +
      '<button type="button" class="big primary clock-btn" data-act="clock">' + (clocked ? 'Clock Out' : 'Clock In') + '</button>' +
      '<button type="button" class="big" data-act="break"' + (clocked ? '' : ' disabled') + '>' + (punch && punch.onBreak ? 'End break' : 'Start break') + '</button></div>';
    return '<h1>My Shift</h1><p class="lede">' + esc((person ? person.name + ' · ' : '') + 'Sample clock, checklist, and time plan. Nothing is written to the live dashboard.') + '</p>' +
      clock + sheetHtml() + productivityHtml(suggestion) + logForm() + doneToday() + reviewBlock() + teamTimeHtml() + ownerQueue() + myShiftsHtml() + payPeriodHtml();
  }

  function deskLoadErrorHtml(message, act) {
    var retry = act === 'retry-events'
      ? '<button type="button" class="big" data-act="retry-events">Retry</button>'
      : act === 'retry-members'
      ? '<button type="button" class="big" data-act="retry-members">Retry</button>'
      : act === 'retry-private-lessons'
      ? '<button type="button" class="big" data-act="retry-private-lessons">Retry</button>'
      : '<button type="button" class="big" data-act="retry-today">Retry</button>';
    return '<div class="note desk-load-error" role="alert"><p>' + esc(message) + '</p>' + retry + '</div>';
  }

  /**
   * An event on the pages of the school that is chosen. One for every school belongs to its own
   * side, so a Go Ninja event never shows at a LVLUP school and the reverse.
   */
  function eventBrand(row) {
    return row && (row.brand === 'goninja' || String(row.locationId || '').indexOf('goninja') === 0) ? 'goninja' : 'lvlup';
  }
  function eventInView(row) {
    if (!row) return false;
    var open = row.allSchools === true || row.all_schools === true || !row.locationId;
    if (!open) return inView(row.locationId);
    var scope = sideNow() === 'both' ? store.schoolScope || 'all' : window.CrmSide.scope() || 'all';
    if (scope !== 'all') return brandOfSchool(scope) === eventBrand(row);
    if (sideNow() !== 'both') return sideNow() === eventBrand(row);
    return visibleBrands().indexOf(eventBrand(row)) >= 0;
  }

  /* Upcoming events on Today can be folded shut. The choice is kept on this device for each login. */
  var EVENTS_FOLD_KEY = 'lvlupTodayEventsFolded';
  var TODAY_EVENTS_MOST = 4;
  function foldBag() {
    try { return JSON.parse(localStorage.getItem(EVENTS_FOLD_KEY) || '{}') || {}; } catch (err) { return {}; }
  }
  function foldWho() { return String(ui.actorEmail || '').toLowerCase() || 'desk'; }
  function eventsFolded() {
    if (ui.eventsFolded == null || ui.eventsFoldedFor !== foldWho()) { ui.eventsFolded = foldBag()[foldWho()] === true; ui.eventsFoldedFor = foldWho(); }
    return ui.eventsFolded === true;
  }
  function foldEvents(shut) {
    ui.eventsFolded = shut === true;
    ui.eventsFoldedFor = foldWho();
    var bag = foldBag();
    if (shut) bag[foldWho()] = true; else delete bag[foldWho()];
    try { localStorage.setItem(EVENTS_FOLD_KEY, JSON.stringify(bag)); } catch (err) { /* private mode */ }
  }

  function eventsStrip() {
    var schoolName = function (id) {
      var place = uiLib.school(id);
      var name = place.name || id;
      if (place.brand && name.indexOf(place.brand) !== 0) return place.brand + ' ' + name;
      return name;
    };
    // The live desk shows the next few published events of the chosen school. Drafts stay on the Events page.
    var live = liveDesk();
    var allow = live ? function (id, row) { return eventInView(row); } : inView;
    var opts = live ? { publishedOnly: true, limit: TODAY_EVENTS_MOST, fold: true, folded: eventsFolded() } : null;
    var kept = catalogEvents().filter(function (row) { return !isPrivateLessonEvent(row); });
    if (live && ui.liveEventsError) {
      var upcoming = rules.deskUpcomingEvents(kept, store.today, allow, opts);
      if (upcoming && upcoming.length) {
        return rules.eventStripHtml(kept, store.today, allow, esc, schoolName, opts) +
          (opts.folded ? '' : deskLoadErrorHtml(ui.liveEventsError, 'retry-events'));
      }
      return '<section class="event-strip" aria-label="Upcoming events"><div class="event-strip-head"><h2>Upcoming events</h2>' +
        '<button type="button" class="textbtn" data-act="tab" data-tab="events">All events</button></div>' +
        deskLoadErrorHtml(ui.liveEventsError, 'retry-events') + '</section>';
    }
    if (live && !ui.liveEvents) opts.loading = 'Loading events…';
    return rules.eventStripHtml(kept, store.today, allow, esc, schoolName, opts);
  }

  function homeGreeting() {
    var first = hqGreetName();
    var h = new Date().getHours();
    var hi = h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
    var n = hqSchoolCount();
    // The live desk counts the classes that are on, as the Classes today tile does, and only once they have
    // arrived for the school that is chosen. Until then the line has no number, never a 0.
    var m = liveDesk() ? (ui.liveSessions ? liveClassCount() : null) : classesHere(store.today).length;
    return '<div class="home-greeting"><h1>' + hi + (first ? ', ' + esc(first) : '') + '</h1>' +
      '<p class="hq-dayline">' + esc(hqDayLine(n, m)) + '</p></div>';
  }

  function today() {
    var view = ui.todayView === 'tasks' ? 'tasks' : 'desk';
    // The scrollable event banners sit inside the Vital Stats block, between the
    // Today tiles and the Monthly Tuition Check (passed to pulseHtml as afterToday).
    // On the live desk the events are a short list under the front desk tools (liveToday).
    var strip = view === 'desk' ? eventsStrip() : '';
    var under = liveDesk() ? strip : '';
    if (liveDesk()) strip = '';
    var pulse = view === 'desk' && window.CrmStudio
      ? window.CrmStudio.pulseHtml(Object.assign({}, studioCtx(), { afterToday: strip }))
      : '';
    if (view === 'desk' && liveDesk() && ui.crmTodayError) {
      pulse = deskLoadErrorHtml(ui.crmTodayError, 'retry-today') + pulse;
    }
    var attention = view === 'desk' && window.CrmGrowth ? window.CrmGrowth.feedHtml(studioCtx()) : '';
    var ask = view === 'desk' && window.CrmGrowth ? window.CrmGrowth.askHtml(studioCtx()) : '';
    var body = liveDesk() ? '' : frontDesk();
    var enrollCta = '<div class="quick-wrap"><button type="button" class="enroll-cta" data-act="new-menu" aria-expanded="' + (ui.newMenuOpen ? 'true' : 'false') + '">＋ New</button>' +
      (ui.newMenuOpen ? '<div class="quick-menu">' +
        '<button type="button" data-act="open-enroll">🥋 Enroll or upgrade someone</button>' +
        '<button type="button" data-act="open-giftcards">🎁 Issue a gift card</button>' +
        (mayCash() ? '<button type="button" data-act="mp-walkin-open">💵 Record cash or a check</button>' : '') +
        '</div>' : '') + '</div>';
    // Greeting and the Vital Stats dashboard lead (event banners sit between the
    // Today tiles and the tuition check). Classes and pickups stay in the
    // collapsible block. Enroll and gift cards stay behind "＋ New".
    var opsInner = body + attention + ask;
    var ops = view === 'desk'
      ? '<details class="home-ops"' + (ui.homeOpsOpen === false ? '' : ' open') + '><summary><span>Front desk &amp; what needs you</span></summary><div class="home-ops-body">' + opsInner + '</div></details>'
      : opsInner;
    var signTop = '';
    if (ui.signOpen && window.CrmGoogleSignIn) signTop = window.CrmGoogleSignIn.cardHtml(esc);
    // The live desk has its own Enroll button. Gift cards finish on practice pages, so they are not offered.
    if (liveDesk()) return signTop + homeGreeting() + liveToday(pulse, under);
    return signTop + homeGreeting() + enrollCta + pulse + (view === 'desk' ? checkinWaiverHold() : '') + todaySwitch(view) + (view === 'desk' ? holdCancelTodayHtml() : '') + ops;
  }

  // Search check-in still pauses here when a required waiver is missing.
  function checkinWaiverHold() {
    if (!ui.waiverHold || !window.CrmWaivers) return '';
    var row = findPerson(ui.waiverHold);
    if (!row || !row.id) return '';
    var pack = window.CrmWaivers.requiredWaivers(window.CrmWaivers.contextForPerson(row));
    var extra = ' data-person="' + esc(row.id) + '" data-kind="checkin" data-subject="' + esc(row.id) + '"';
    var names = memberNameParts(row);
    return '<section class="card checkin-waiver-hold" aria-label="Waiver needed"><p class="meta">Check in ' + esc(names.name || ((row.first || '') + ' ' + (row.last || '')).trim() || 'student') + '</p>' +
      window.CrmWaivers.promptHtml(pack, extra) +
      '<button type="button" class="big" data-act="checkin" data-force="1" data-id="' + esc(row.id) + '">Check in anyway</button></section>';
  }

  function partyTeaser() {
    if (partyDesk()) return partyDesk().card(partyCtx());
    var lib = window.CrmParties;
    if (!lib) return '';
    var groups = lib.staffGroups(new Date(), inView);
    var count = groups.today.length + groups.upcoming.length;
    if (!count) return '';
    var first = groups.today[0] || groups.upcoming[0];
    return '<button type="button" class="card party-card" data-act="party-list"><strong>Parties</strong><span>' + count + ' today and upcoming</span><span class="meta">' + esc(first.childName) + ' · ' + esc(first.rsvped) + ' RSVP\'d</span></button>';
  }

  function partyScreen() {
    if (partyDesk()) return partyDesk().page(partyCtx());
    var lib = window.CrmParties;
    if (!lib) return '<p>Party list is unavailable.</p>';
    if (ui.partyScreen !== 'list') {
      var row = lib.findId(ui.partyScreen);
      if (!row) ui.partyScreen = 'list';
      else return lib.staffDetailHtml(row, { leadsOpen: ui.partyLeads === row.id });
    }
    return lib.staffListHtml(lib.staffGroups(new Date(), inView));
  }

  /** Live Today. A login that sees the company's money gets Vital Stats first. Everyone else gets the class
   * that is on now or next, open with its list. */
  function liveToday(pulse, strip) {
    if (!liveSignedIn()) return '<div class="card sign-card"><h3>Sign in to start</h3><p>Use your staff Google account.</p><button type="button" class="big primary" data-act="sign-open">Sign in</button></div>';
    var note = ui.liveNote ? uiLib.liveNote(ui.liveNote) : '';
    // Which of the two pages this is comes with the login. Until then nothing is drawn that would trade places.
    if (!ui.deskAnswered) return note + '<p class="quiet" role="status">Loading today…</p>' + uiLib.signCard('staff');
    var home = window.CrmLiveHome;
    var scope = store.schoolScope || 'all';
    var about = {
      esc: esc, today: ui.crmToday, todayError: ui.crmTodayError,
      radar: window.CrmRetentionRadar ? window.CrmRetentionRadar.state.live : null,
      radarError: window.CrmRetentionRadar ? window.CrmRetentionRadar.state.error : '',
      leads: pipelineCounts().leads, leadsKnown: pipelineCountsKnown(), classCount: ui.liveSessions ? liveClassCount() : null,
      scope: store.schoolScope || 'all', school: uiLib.school, time: rules.prettyTime,
      sessions: ui.liveSessions, sessionsError: ui.liveSessionsError, classes: liveClassesToday(),
      firstToday: window.CrmFirstClass ? window.CrmFirstClass.todayHtml(firstCtx()) : '', firstTasks: (window.CrmFirstClass ? window.CrmFirstClass.tasksHtml(firstCtx()) : '') + (window.CrmWebAsks ? window.CrmWebAsks.todayHtml(webCtx()) : '') + holdCancelTodayHtml(), autoTasks: window.CrmMemberAutomations && sideNow() !== 'goninja' ? window.CrmMemberAutomations.tasksHtml(firstCtx()) : '', firstBook: !!window.CrmFirstClass && window.CrmFirstClass.canBook(),
      clockUrl: window.CrmLivePages.clockUrl, scheduleUrl: shiftOn() ? '' : window.CrmLivePages.scheduleUrl, canSell: can('pos'), mayCash: mayCash(), canBill: can('billing'), canEnroll: !ui.actorCoach,
      numbersFirst: ui.canFinance === true, now: clockNow(), earlierOpen: ui.homeEarlier === true, canceledOpen: ui.homeCanceled === true, list: homeList, counts: homeCounts, pick: ui.homeClass || '',
      ahead: ui.actorLead ? window.CrmCheckIn.aheadHtml(esc, uiLib.school, store.schoolScope || 'all') : '',
    };
    ui.homeOpen = home.openIds(about);
    askHomeRosters();
    about.listLoading = !window.CrmClassList && ui.homeOpen.some(function (id) { return !ui.homeRosters[id].rows && !ui.homeRosters[id].error; });
    // The front desk tools come first. The events are a short list under them that folds shut.
    var desk = home.deskHtml(about) + birthdaysInClassHtml(hqData()) + partyTeaser() + (strip || '');
    if (!ui.canFinance) return note + desk + pulse + uiLib.signCard('staff');
    // The morning card (package 4) is above everything for a login that sees the money.
    var morning = window.CrmOwnerNumbers ? window.CrmOwnerNumbers.morningHtml(moneyCtx()) : '';
    var waiting = !ui.crmTodayError && !ui.crmToday;
    return note + morning + home.room('numbers', scope, waiting, pulse, ui.crmTodayError) + desk + uiLib.signCard('staff');
  }

  /* The lists of the classes that are open on Today: session id -> { rows, canMark, error }. */
  function askHomeRosters(again) {
    ui.homeRosters = ui.homeRosters || {};
    (ui.homeOpen || []).forEach(function (id) {
      if (window.CrmClassList || (ui.homeRosters[id] && !again)) { ui.homeRosters[id] = ui.homeRosters[id] || {}; return; }
      var was = ui.homeRosters[id] = ui.homeRosters[id] || {};
      uiLib.api('/v1/schedule/sessions/' + encodeURIComponent(id) + '/roster').then(function (res) {
        var ok = res.ok && res.body && Array.isArray(res.body.roster);
        // A list that is already on screen stays when a later try does not answer.
        if (!ok && was.rows) return;
        ui.homeRosters[id] = ok ? { rows: res.body.roster, canMark: res.body.canMark === true } : { error: res.offline ? 'The CRM did not answer. This list did not load.' : 'This list did not load.' };
        ui.holdScroll = true;
        render();
      });
    });
  }

  /** The list inside an open class on Today. It is the list the class itself shows. */
  function homeList(cls) {
    if (window.CrmClassList) return { own: true, html: window.CrmClassList.html(cls, classListCtx('today')) };
    var mine = (ui.homeRosters || {})[cls.id] || {};
    if (mine.error) return { html: tryAgainHtml(mine.error, 'retry-home-rosters') };
    var was = [ui.liveSessionRoster, ui.liveSessionCanMark, ui.liveSessionRosterError];
    ui.liveSessionRoster = mine.rows || null; ui.liveSessionCanMark = mine.canMark === true; ui.liveSessionRosterError = '';
    var html = liveRosterHtml(cls);
    ui.liveSessionRoster = was[0]; ui.liveSessionCanMark = was[1]; ui.liveSessionRosterError = was[2];
    return { html: html };
  }
  function homeCounts(id) {
    var rows = ((ui.homeRosters || {})[id] || {}).rows;
    if (!rows) return null;
    var seats = rows.filter(function (row) { return row.status === 'booked'; });
    return { booked: seats.length, checkedIn: seats.filter(function (row) { return row.inThisClass || row.checkedInAt; }).length };
  }

  /** Today moves on by itself: the next class opens a quarter of an hour before it starts, and a child
   * checked in at another desk shows here. Only while the page is on screen and nothing is open over it. */
  function keepTodayFresh() {
    if (!liveDesk() || !liveSignedIn() || ui.tab !== 'today' || document.hidden) return;
    if (ui.drawer || ui.classOpen || ui.eventFocus || ui.cmdOpen || ui.composeOpen || ui.moreOpen || ui.newMenuOpen) return;
    if (/^(INPUT|TEXTAREA|SELECT)$/.test((document.activeElement || {}).tagName || '')) return;
    askHomeRosters(true);
    pullLiveSessions(true);
  }

  /** What the free first class code may use from this page. */
  function firstCtx() {
    return {
      ui: ui, api: uiLib.api, render: render, toast: toast, scope: store.schoolScope || 'all', school: uiLib.school, owner: !!(store.me && (store.me.platformRole === 'owner' || store.me.role === 'admin')),
      enroll: function (leadId) { openEnrollment(leadId); },
      book: function (here) { openEnrollment('', here ? 'walk-in' : 'trial'); },
      changed: function () {
        pullLiveToday();
        pullLiveSessions();
        if (ui.classOpen) pullSessionRoster(ui.classOpen);
        if (ui.peopleView === 'pipeline') pullPipeline();
      },
    };
  }

  /** What families wrote on the websites (ui/web-asks.js). Not asked for an instructor, so it waits until /v1/me has said who signed in. */
  function webCtx() {
    var place = sideNow() === 'goninja' ? window.CrmSide.scope() : store.schoolScope || 'all';
    return { esc: esc, api: uiLib.api, money: uiLib.money, school: uiLib.school, scope: place, query: sideQuery(), ninja: sideNow() !== 'lvlup', inView: sideNow() === 'goninja' ? window.CrmSide.holds : inView, off: !liveSignedIn() || !ui.accountAnswered || !!ui.actorCoach, render: function () { ui.holdScroll = true; render(); } };
  }

  /** The classes on today at the chosen school, without the canceled ones. The greeting and the Classes today tile both use it. */
  function liveClassCount() {
    return classesHere(store.today).filter(function (cls) { return cls.status !== 'cancelled'; }).length;
  }

  function liveClassesToday() {
    return classesHere(store.today).slice().sort(function (a, b) {
      return ((store.schoolScope || 'all') === 'all' ? String(a.locationId).localeCompare(String(b.locationId)) : 0) || (a.time + a.title).localeCompare(b.time + b.title);
    });
  }

  function frontDesk() {
    var todayRows = classesHere(store.today);
    var rows = todayRows.length ? todayRows : upcomingHere().slice(0, 1);
    var heading = todayRows.length ? 'Classes' : 'Next class';
    var allSchools = (store.schoolScope || 'all') === 'all';
    var place = allSchools ? { id: 'all', name: 'All Schools', city: '' } : uiLib.school(schoolId());
    var where = allSchools ? 'All Schools' : (place.id === 'eastmad' ? place.name + ' · ' + place.city : place.name);
    var checked = liveDesk()
      ? ((ui.crmToday && ui.crmToday.attendanceToday) || 0)
      : store.checkins.filter(function (row) { return row.ok; }).length;
    var readyCount = store.orders.filter(function (order) {
      return order.fulfillmentMethod === 'studio_pickup' && order.fulfillmentStatus === 'ready_for_pickup' && inView(order.pickupLocationId);
    }).length;
    var alerts = deskPeople().filter(function (row) { return inView(row.school) && row.card === 'expired'; }).length;
    var sign = '';
    if (uiLib.dataMode() === 'live') sign += uiLib.liveNote(ui.liveNote);
    if (ui.signOpen) {
      if (uiLib.dataMode() === 'live') sign += uiLib.signCard('staff');
    } else if (uiLib.dataMode() === 'live' && !uiLib.token() && !uiLib.firebaseIdToken()) {
      sign += '<button type="button" class="big" data-act="sign-open">Sign in</button>';
    } else if (uiLib.dataMode() === 'live') {
      sign += uiLib.signCard('staff');
    }
    // The time-clock punch lives on My Shift; the per-school / per-program counts
    // duplicate the Vital Stats dashboard and the Members tab — both dropped from the
    // home. Keep the genuine front-desk operational items (what needs a person today).
    return sign + hqSummarySection() + hqLaunchRow() + partyTeaser() + shiftShortcuts() +
      '<div class="kpis"><div class="kpi"><span>Classes Today</span><strong>' + (classesHere(store.today).length) + '</strong></div>' +
      '<div class="kpi"><span>Checked In</span><strong>' + checked + '</strong></div>' +
      '<div class="kpi"><span>Pro Shop Pickups Ready</span><strong>' + readyCount + '</strong></div>' +
      '<div class="kpi"><span>Billing Alerts</span><strong>' + alerts + '</strong></div></div>' +
      '<h2>' + heading + '</h2>' + (rows.length ? frontClassList(rows) : '<div class="card empty-state"><strong>No classes at this school today.</strong><p>Open Schedule for the rest of the week.</p></div>') +
      '<h2>Pro Shop pickup queue</h2>' + queue('studio_pickup') +
      '<h2>Shipping</h2>' + queue('ship_to_home');
  }

  function frontClassList(rows) {
    var allSchools = (store.schoolScope || 'all') === 'all';
    var html = '';
    var lastSchool = '';
    rows.forEach(function (cls) {
      if (allSchools && cls.locationId !== lastSchool) {
        lastSchool = cls.locationId;
        html += '<h3 class="school-sub">' + esc(uiLib.school(cls.locationId).name) + '</h3>';
      }
      html += '<div class="card"><h3>' + esc(cls.title) + '</h3><div>' + esc(rules.prettyDate(cls.date) + ' · ' + rules.prettyTime(cls.time) + ' · ' + cls.program + (cls.instructor ? ' · ' + cls.instructor : '')) + '</div></div>';
    });
    return html;
  }

  function roster() {
    if (ui.liveMembers && ui.liveMembers.length) return ui.liveMembers;
    if (liveDesk()) return ui.liveMembers || [];
    return uiLib.people();
  }

  function deskPeople() {
    return liveDesk() ? roster() : uiLib.people();
  }

  function memberNameParts(row) {
    row = row || {};
    var first = String(row.first || row.firstName || row.first_name || '').trim();
    var last = String(row.last || row.lastName || row.last_name || '').trim();
    if (!first && !last) {
      var full = String(row.name || row.full_name || row.fullName || '').trim();
      if (full) {
        var bits = full.split(/\s+/);
        first = bits.shift() || '';
        last = bits.join(' ');
      }
    }
    return { first: first, last: last, name: (first + ' ' + last).trim() };
  }

  function memberSchoolId(row) {
    row = row || {};
    return row.school || row.locationId || row.location_id || '';
  }

  function memberSearchText(row) {
    var names = memberNameParts(row);
    var schoolIdValue = memberSchoolId(row);
    var place = uiLib.school(schoolIdValue);
    return [
      names.first,
      names.last,
      names.name,
      row.familyName,
      row.family_name,
      row.familyLast,
      row.guardianName,
      row.guardian_name,
      row.parentName,
      place && place.name,
      schoolIdValue,
    ].join(' ').toLowerCase();
  }

  function memberMatchesQuery(row, query) {
    if (!String(query || '').trim()) return true;
    return uiLib.nameFinds(memberSearchText(row), query);
  }

  var ONLY_SCHOOL = 3;
  /** How near a match is: the name starts like this, the name has it, the family has it, or only the school is called that. */
  function nameFar(row, query) {
    var name = memberNameParts(row).name;
    if ((' ' + uiLib.nameWords(name).join(' ')).indexOf(' ' + uiLib.nameWords(query).join(' ')) >= 0) return 0;
    if (uiLib.nameFinds(name, query)) return 1;
    return uiLib.nameFinds([name, row.familyName, row.familyLast, row.guardianName].join(' '), query) ? 2 : ONLY_SCHOOL;
  }

  function liveRosterPending() {
    return liveDesk() && liveSignedIn() && ui.liveMembersState !== 'ready' && ui.liveMembersState !== 'error';
  }

  function liveRosterStatusHtml() {
    if (!liveDesk()) return '';
    if (!liveSignedIn()) return '<p class="empty-state"><strong>Sign in to load the live roster.</strong></p>';
    if (ui.liveMembersState === 'error') {
      return deskLoadErrorHtml(ui.liveMembersError || 'The live roster could not be loaded.', 'retry-members');
    }
    if (liveRosterPending() || ui.liveMembersState === 'loading' || ui.liveMembers == null) {
      return '<p class="empty-state"><strong>Loading live students…</strong></p>';
    }
    return '';
  }

  function applyRankView(person) {
    if (!person || !window.CrmRankEvents) return person;
    var view = window.CrmRankEvents.personView(person, store.rankLedger || { ranks: [], tournaments: [] });
    var hasResult = view && (view.advanced || (view.tournaments && view.tournaments.length));
    var next = hasResult ? Object.assign({}, person, {
      belt: view.rankName || person.belt,
      canonicalId: view.canonicalId,
      progressSince: view.progressSince,
      classesSinceReset: view.progressSince ? 0 : person.classesSinceReset,
      lastPromotionOn: view.rankStartedOn || person.lastPromotionOn,
      rankEventView: view,
    }) : Object.assign({}, person);
    // The rank math uses the preview roster. A studio row can reuse the same
    // sample id for a different program (Skyler is Songahm in the preview and
    // a Go Ninja trial in the studio catalog). Keep the preview program and
    // school when the result is on the Songahm ladder.
    var preview = deskPeople().filter(function (row) { return row.id === person.id; })[0];
    var canon = (view && view.canonicalId) || (preview && window.CrmRankEvents.canonicalForPerson(preview));
    if (preview && canon && window.CrmRankEvents.countsTournamentCredit(canon) && preview.program && preview.program !== next.program) {
      next.program = preview.program;
      next.programCode = preview.programCode;
      next.programLabel = preview.programLabel || preview.program;
      next.school = preview.school;
      if (!(view && view.advanced)) next.belt = preview.belt || next.belt;
    }
    return next;
  }

  /** A row of the last answer of any search on the page. */
  function searchHit(id) {
    return Object.keys(ui.studentSearches).reduce(function (found, slot) { return found || ui.studentSearches[slot].hits.filter(function (row) { return row.id === id; })[0] || null; }, null);
  }

  /** Someone Find returned who is not in the loaded roster, such as a canceled student. */
  function searchPerson(id) {
    var hit = searchHit(id);
    if (hit && hit.kind !== 'lead') return mapMember({ id: hit.id, name: hit.name, locationId: hit.locationId, status: hit.status, planName: hit.membership || '', rankName: hit.rank || '', familyId: hit.familyId, familyName: hit.familyName });
    return (ui.knownPeople && ui.knownPeople[id]) || null;
  }

  function findPerson(id) {
    var sample = liveDesk() ? null : (window.CrmSampleRoster && window.CrmSampleRoster.member(id));
    var live = (ui.liveMembers || []).filter(function (row) { return row.id === id; })[0];
    var preview = liveDesk() ? null : deskPeople().filter(function (row) { return row.id === id; })[0];
    var extra = liveDesk() ? null : (window.CrmStudio && window.CrmStudio.lookup(id));
    var base = sample || live;
    if (!base && preview && extra) {
      base = Object.assign({}, preview, extra, {
        note: preview.note || extra.note,
        card: preview.card,
        tag: preview.tag,
        soldBy: preview.soldBy,
        planCents: preview.planCents,
      });
    }
    if (liveDesk()) return applyRankView(base || live || searchPerson(id));
    return applyRankView(base || preview || extra || uiLib.person(id));
  }

  function queue(method) {
    var rows = store.orders.filter(function (order) {
      if (order.fulfillmentMethod !== method) return false;
      if (order.fulfillmentStatus === 'picked_up' || order.fulfillmentStatus === 'delivered') return false;
      if (method === 'studio_pickup') return inView(order.pickupLocationId);
      return inView(uiLib.person(order.personId).school);
    });
    if (!rows.length) return '<p class="empty-state"><strong>Nothing waiting.</strong> Sales that need a pickup or a shipment show up here.</p>';
    return rows.map(function (order) {
      var next = rules.nextFulfillmentStatus(order.fulfillmentMethod, order.fulfillmentStatus);
      var who = uiLib.person(order.personId);
      var track = next === 'shipped'
        ? '<label>Tracking, optional<input id="track-' + esc(order.id) + '" placeholder="SAMPLETRACK"></label>'
        : '';
      return '<div class="card queue-card"><strong>' + uiLib.icon(method === 'studio_pickup' ? 'store' : 'truck') + ' <span>' + esc(rules.orderStatusLabel(order, uiLib.names())) + '</span></strong><div class="meta">' + esc(who.first + ' · ' + (order.lines[0] ? order.lines[0].name : 'Item')) + '</div>' +
        track +
        (next ? '<button type="button" class="big primary" data-act="fulfill" data-id="' + esc(order.id) + '">' + esc(rules.actionLabel(next)) + '</button>' : '') +
        '</div>';
    }).join('');
  }

  function faceHtml(row) {
    if (row && row.avatarUrl) return '<img class="face" alt="" src="' + esc(row.avatarUrl) + '">';
    return '<span class="face">' + esc(String((row && row.first) || '?').slice(0, 1)) + '</span>';
  }
  /** Photo frames follow the belt. A black belt is black, never gold. */
  function beltFrames() { return window.CrmBeltFrame; }
  function beltFrame(row) { return beltFrames() ? beltFrames().beltFrame(row) : 'belt-gold'; }
  function degreeBarsHtml(row) { return beltFrames() ? beltFrames().degreeBarsHtml(row) : ''; }
  function avatarHtml(row) {
    return '<span class="avatar ' + beltFrame(row) + '">' + faceHtml(row) + degreeBarsHtml(row) + '</span>';
  }

  function photoRows() {
    return (data.memberPhotos || []).map(function (row) {
      return Object.assign({}, row, ui.photoMods[row.id] || {});
    }).filter(function (row) {
      if (row.status === 'deleted') return false;
      if (!inView(row.school)) return false;
      if (ui.photoFilter === 'featured') return row.featured;
      if (ui.photoFilter === 'all') return true;
      return row.status === ui.photoFilter;
    });
  }

  function photosView() {
    var filters = [['pending', 'Pending'], ['approved', 'Approved'], ['hidden', 'Hidden'], ['featured', 'Featured']];
    var chips = filters.map(function (row) {
      var on = ui.photoFilter === row[0];
      return '<button type="button" class="chip' + (on ? ' on' : '') + '" data-act="photo-filter" data-id="' + row[0] + '"' + (on ? ' aria-pressed="true"' : '') + '>' + esc(row[1]) + '</button>';
    }).join('');
    var rows = photoRows();
    var cards = rows.map(function (row) {
      var featureDisabled = !row.consent || row.status !== 'approved';
      var featureLabel = row.featured ? 'Unfeature' : 'Feature';
      var featureAct = row.featured ? 'unfeature' : 'feature';
      return '<article class="card photo-card" data-photo="' + esc(row.id) + '"><img alt="' + esc(row.caption || 'Member photo') + '" src="' + esc(row.imageUrl) + '">' +
        '<strong>' + esc(row.first + ' ' + row.last) + '</strong><div class="meta">' + esc(row.caption + ' · ' + row.context + ' · ' + uiLib.school(row.school).name) + '</div>' +
        '<div class="meta">' + (row.minor ? 'Minor · household and staff' : 'Adult') + (row.consent ? ' · consent on' : ' · consent off') + '</div>' +
        '<div class="photo-actions">' +
        (row.status === 'pending' ? '<button type="button" class="big primary" data-act="photo-mod" data-id="' + esc(row.id) + '" data-photo-act="approve">Approve</button>' : '') +
        '<button type="button" class="big" data-act="photo-mod" data-id="' + esc(row.id) + '" data-photo-act="hide">Hide</button>' +
        '<button type="button" class="big" data-act="photo-mod" data-id="' + esc(row.id) + '" data-photo-act="delete">Delete</button>' +
        '<button type="button" class="big" data-act="photo-mod" data-id="' + esc(row.id) + '" data-photo-act="' + featureAct + '"' + (featureDisabled ? ' disabled' : '') + '>' + featureLabel + '</button>' +
        '</div></article>';
    }).join('');
    return '<section class="photo-moderation" aria-label="Photo moderation"><h1>Photos</h1>' +
      '<p class="lede">Member uploads for this school. Minors stay visible to the household and staff. Featuring a photo for a recap needs household consent. These links are not public.</p>' +
      '<div class="chips" aria-label="Photo queue">' + chips + '</div>' +
      '<div class="photo-grid">' + (cards || '<p class="quiet">No photos for this school.</p>') + '</div></section>';
  }

  function journeyHtml(who) {
    var rows = (data.journey && data.journey[who.id]) || [];
    if (!rows.length) return '';
    var items = rows.map(function (row) {
      var photo = row.photoId ? (data.memberPhotos || []).filter(function (item) { return item.id === row.photoId; })[0] : null;
      var shot = photo ? '<img alt="' + esc(photo.caption || '') + '" src="' + esc(photo.imageUrl) + '">' : '';
      return '<article><i></i><div><strong>' + esc(row.title) + '</strong><div class="meta">' + esc(row.date + ' · ' + row.location + (row.result ? ' · ' + row.result : '')) + '</div>' + shot + '</div></article>';
    }).join('');
    return '<h2>Scrapbook</h2><div class="journey">' + items + '</div><p class="meta">Private to the household and staff. Sample timeline only.</p>';
  }

  function moderatePhoto(id, action) {
    var row = (data.memberPhotos || []).filter(function (item) { return item.id === id; })[0];
    if (!row) return;
    var current = Object.assign({}, row, ui.photoMods[id] || {});
    if ((action === 'feature' || action === 'unfeature') && (!current.consent || current.status !== 'approved') && action === 'feature') {
      toast('bad', 'Featuring needs household photo consent and an approved photo.');
      return;
    }
    var next = Object.assign({}, current);
    if (action === 'approve') next.status = 'approved';
    if (action === 'hide') { next.status = 'hidden'; next.featured = false; }
    if (action === 'delete') next.status = 'deleted';
    if (action === 'feature') next.featured = true;
    if (action === 'unfeature') next.featured = false;
    ui.photoMods[id] = next;
    var note = action === 'approve' ? 'Approved. Still private.' : action === 'hide' ? 'Hidden from the household gallery.' : action === 'delete' ? 'Deleted.' : action === 'feature' ? 'Featured for a staff recap. The link stays private.' : 'Removed from the recap.';
    toast('ok', note);
  }

  function pipelineCounts() {
    if (uiLib.dataMode() === 'live' && ui.pipelineLive && ui.pipelineLive.counts) return ui.pipelineLive.counts;
    // The live desk waits for the answer for the school that is chosen. The rows on the old Leads page are every
    // lead there ever was at the school asked before, so their number is never shown as the new leads.
    if (liveDesk()) return {};
    var sample = pipeSampleRows('leads');
    return (sample && sample.counts) || {};
  }
  /** True when the counts on screen are the chosen school's own. Until then a tile shows that it is loading. */
  function pipelineCountsKnown() {
    if (!liveDesk() || (uiLib.dataMode() === 'live' && ui.pipelineLive && ui.pipelineLive.counts)) return true;
    // Nothing is on its way: the answer did not come, or this login is not asked. Then there is nothing to wait for.
    return !ui.pipelineWaiting;
  }
  function countBadge(n) {
    var num = Number(n) || 0;
    if (num <= 0) return '';
    var label = num > 99 ? '99+' : String(num);
    return '<span class="nav-badge">' + label + '</span>';
  }
  function askPipelineCount() {
    if (uiLib.dataMode() !== 'live' || !uiLib.token() || ui.pipelineLive || ui.pipelineCountAsked || sideAsks()) return;
    ui.pipelineCountAsked = true;
    pullPipeline();
  }
  function memberStageSwitch() {
    askPipelineCount();
    var counts = pipelineCounts();
    var stage = 'members';
    if (ui.peopleView === 'pipeline' && ui.pipelineBucket === 'trials') stage = 'trials';
    else if (ui.peopleView === 'pipeline' && (ui.pipelineBucket || 'leads') === 'leads') stage = 'leads';
    function btn(id, label, n) {
      var on = stage === id;
      return '<button type="button" role="tab" class="' + (on ? 'on' : '') + '" data-act="member-stage" data-stage="' + id + '" aria-selected="' + (on ? 'true' : 'false') + '"><span>' + esc(label) + '</span>' + (id === 'members' ? '' : countBadge(n)) + '</button>';
    }
    return '<div class="segment cols-3 member-stage" role="tablist" aria-label="Members">' +
      btn('members', 'Members') + btn('leads', 'Leads', counts.leads) + btn('trials', 'Trials', counts.trials) + '</div>';
  }
  function openMemberStage(stage) {
    ui.cmdOpen = false;
    ui.moreOpen = false;
    ui.tab = 'people';
    ui.profileScreen = '';
    ui.drawer = '';
    ui.hqDetail = '';
    ui.partyScreen = '';
    ui.waiverScreen = '';
    if (stage !== 'members') {
      ui.peopleView = 'pipeline';
      ui.pipelineBucket = PIPE_BUCKETS.some(function (b) { return b[0] === stage; }) ? stage : 'leads';
      ui.pipelineLive = null;
      ui.pipelineCountAsked = true;
      pullPipeline();
      go(stageHash(ui.pipelineBucket));
    } else {
      ui.peopleView = 'members';
      go('#members');
    }
    render();
  }

  function peopleSplit(html) {
    if (!isIpadLandscape()) return html;
    var view = ui.peopleView || 'members';
    if (view !== 'members' && view !== 'pipeline' && view !== 'leads') return html;
    if (!ui.drawer && !(ui.leadOpen && leadDesk()) && membersList() && view === 'members') return html; // the table has the whole width until a student is opened
    var detail = ui.drawer
      ? drawerInner()
      : ui.leadOpen && leadDesk() ? leadDesk().html(leadCtx())
      : (ui.leadPick ? leadDetailHtml(ui.leadPick) : '<div class="ipad-empty"><strong>Select a person</strong><p>Tap a name to keep the list in place and open the profile here.</p></div>');
    return '<div class="ipad-split members-split" data-split="members"><div class="ipad-split-master">' + html +
      '</div><aside class="ipad-split-detail" aria-label="Member profile">' + detail + '</aside></div>';
  }

  function leadDetailHtml(id) {
    var data0 = pipelineData(ui.pipelineBucket || 'leads');
    var row = (data0.rows || []).filter(function (item) { return String(item.id) === String(id); })[0];
    if (!row) return '<div class="ipad-empty"><strong>Lead</strong><p>That lead is not in this list.</p></div>';
    return '<div class="who-head"><div><h1>' + esc(row.name) + '</h1><p class="lede">' + esc(uiLib.school(row.locationId).name) + '</p></div></div>' +
      pipeCard(row);
  }

  function people() {
    return peopleSplit(peopleBody());
  }

  function peopleBody() {
    var view = ui.peopleView || 'members';
    if (liveDesk() && !liveSignedIn()) return '<h1>Members</h1>' + liveRosterStatusHtml() + '<button type="button" class="big primary" data-act="sign-open">Sign in</button>';
    var studio = window.CrmStudio;
    if (view === 'pipeline') return memberStageSwitch() + pipelineView();
    if (liveDesk() && window.CrmLeadLists && window.CrmLeadLists.owns(view)) return window.CrmLeadLists.page(leadCtx());
    if (view === 'ads') return adsReportView();
    if (view === 'social') return socialView();
    if (view === 'audience') {
      ui.inboxView = 'compose';
      return inbox();
    }
    if (view === 'reviews') return reviewsView();
    if (view === 'settings') return adminSettingsView();
    var head = studio ? studio.switcher(studioCtx()) : '';
    if (view === 'cancels') return head + cancelsPage();
    if (view === 'metrics') return head + growth();
    if (view === 'map') return head + studentMapView();
    if (view === 'funnel') return head + conversionFunnelView();
    if (view === 'belttest') return head + beltTestingView();
    if (view === 'photos') return head + photosView();
    if (view === 'growth' && window.CrmGrowth) return head + window.CrmGrowth.page(studioCtx());
    if (studio && view === 'report') return head + studio.reportHtml(studioCtx());
    if (studio && view === 'retention') return head + studio.retentionHtml(studioCtx());
    if (studio && view === 'testing') return head + studio.testingHtml(studioCtx());
    if (studio && view === 'quizzes') return head + studio.quizzesHtml(studioCtx());
    if (liveDesk() && (view === 'camp' || view === 'academy' || view === 'legacy')) {
      return head + '<p class="empty-state"><strong>This list loads from the live roster.</strong></p>';
    }
    if (view === 'camp' && window.CrmSampleRoster) return head + window.CrmSampleRoster.campHtml(ui);
    if (view === 'academy' && window.CrmSampleRoster) return head + window.CrmSampleRoster.nmaHtml(ui, store.today);
    if (view === 'members' && ui.profileScreen && window.CrmProfile) return head + window.CrmProfile.screen(ui);
    if (view === 'legacy' && window.CrmSampleRoster) return head + window.CrmSampleRoster.legacyRosterHtml(ui);
    if (view === 'members' && window.CrmSampleRoster && !liveDesk()) {
      // All members first, then rank-progress for color belts, then the black-belt
      // section (grouped by degree, split by school).
      return head + memberStageSwitch() + (window.CrmProfile ? window.CrmProfile.rosterBar() : '') + window.CrmSampleRoster.membersHtml(ui) +
        colorBeltProgress() + blackBeltList();
    }
    if (liveDesk() && view === 'leads') {
      if (!ui.liveLeads) pullLiveLeads();
      var leadRows = (ui.liveLeads || []).filter(function (row) {
        var q = ui.query.trim().toLowerCase();
        if (q && ((row.first || '') + ' ' + (row.last || '')).toLowerCase().indexOf(q) < 0) return false;
        return inView(row.locationId);
      });
      var leadTotal = ui.liveLeadsTotal || leadRows.length;
      var leadPager = '<div class="chips"><button type="button" class="chip" data-act="lead-page" data-dir="-1"' + ((ui.leadOffset || 0) <= 0 ? ' disabled' : '') + '>Previous</button>' +
        '<span class="meta">' + leadTotal + ' lead' + (leadTotal === 1 ? '' : 's') + '</span>' +
        '<button type="button" class="chip" data-act="lead-page" data-dir="1"' + (((ui.leadOffset || 0) + 50) >= leadTotal ? ' disabled' : '') + '>Next</button></div>';
      return head + memberStageSwitch() + '<h1>Leads</h1><p class="lede">New families and the leads that came over from GymDesk.</p>' +
        '<label>Search<input id="people-q" placeholder="Search leads" value="' + esc(ui.query) + '"></label>' + leadPager +
        '<div class="stack">' + (ui.liveLeadsError ? tryAgainHtml(ui.liveLeadsError, 'retry-leads') : ui.liveLeads == null ? '<p class="quiet">Loading…</p>' : leadRows.length ? leadRows.map(function (row) {
          return '<div class="card"><strong>' + esc((row.first || '') + ' ' + (row.last || '')) + '</strong><span class="meta">' + esc((row.status || '') + ' · ' + uiLib.school(row.locationId).name + (row.source ? ' · ' + row.source : '')) + '</span></div>';
        }).join('') : '<p class="empty-state"><strong>No leads in this view.</strong></p>') + '</div>' + leadPager;
    }
    if (view === 'members' && membersList()) return head + memberStageSwitch() + '<h1>Members</h1>' + membersList().html(membersListCtx());
    if (liveDesk() && view === 'members') ensureLiveMembers();
    var rosterStatus = (liveDesk() && view === 'members') ? liveRosterStatusHtml() : '';
    var rows = rosterStatus ? [] : filtered();
    var title = view === 'leads' ? 'Leads' : 'Members';
    var lede = view === 'leads'
      ? 'Trials and new families. Tap the bubble for a draft. Nothing is sent.'
      : liveDesk() ? 'Search, then tap a name. The bubble writes them a text.' : 'Search, then tap a name. The bubble drafts a note without leaving the list.';
    return head + memberStageSwitch() + '<h1>' + title + '</h1><p class="lede">' + lede + '</p>' +
      '<label>Search<input id="people-q" placeholder="' + (liveDesk() ? 'Search members' : 'Search sample members') + '" value="' + esc(ui.query) + '"></label>' +
      '<div class="chips">' +
      chip('all', 'All') + chip('active', 'Active') + (sideNow() === 'goninja' ? '' : chip('hold', 'Hold')) + (sideNow() === 'goninja' ? chip('cancelled', 'Left') : chip('cancelled', 'Canceled')) + chip('expired', 'Expired Card') + chip('trial', liveDesk() ? 'Trial' : 'Tag · Trial') + (liveDesk() ? '' : chip('alex', 'Sold by Alex')) +
      '</div><div class="stack">' + (rosterStatus || (rows.length ? rows.map(function (row) {
        var statusBit = (row.status === 'hold' || row.status === 'cancelled' || row.status === 'canceled') ? (' · ' + row.status) : '';
        var meta = esc((liveDesk() && row.status === 'trial' ? [row.belt === 'Member' ? '' : row.belt, 'Trial'] : [row.belt, row.tag]).filter(Boolean).join(' · ') + (liveDesk() ? '' : statusBit) + ' · ' + uiLib.school(row.school).name);
        if (studio) return studio.line(studioCtx(), row, 'open', meta, view === 'members' ? viewAsButton(row) : '');
        return '<button type="button" class="rowbtn roster-row" data-act="open" data-id="' + esc(row.id) + '">' + avatarHtml(row) + '<span><strong>' + esc(row.first + ' ' + row.last) + '</strong><span class="meta">' + meta + '</span></span></button>';
      }).join('') : nobodyHere())) + '</div>';
  }

  function chip(id, label) {
    return '<button type="button" class="chip' + (ui.filter === id ? ' on' : '') + '" data-act="filter" data-id="' + id + '">' + esc(label) + '</button>';
  }

  function viewAsButton(who, wide) {
    return liveDesk() && window.CrmViewAs ? window.CrmViewAs.buttonHtml(esc, who, wide) : '';
  }

  /** "Search all schools" counts for the words it was pressed for. */
  function peopleWide() { return !!ui.peopleWide && ui.peopleWide === ui.query.trim(); }
  function peopleSearch() { return studentSearch('people', ui.query, { place: peopleWide() ? '' : currentScope(), side: sideNow(), find: true }); }
  function nobodyHere() {
    var asked = liveDesk() && ui.query.trim() ? peopleSearch().state : '';
    if (asked === 'loading') return '<p class="quiet" role="status">Looking…</p>';
    if (asked === 'error') return tryAgainHtml('The search did not load.', 'people-again');
    return '<p class="empty-state"><strong>No one in this view.</strong> ' + (liveDesk() && ui.filter === 'trial' ? 'New families with a trial class booked are under Trials.' : 'Clear the search or switch the filter.') + '</p>' +
      (asked && currentScope() !== 'all' && !peopleWide() && severalSchools() ? everySchoolButton('people-everywhere') : '');
  }

  function filtered() {
    var q = ui.query.trim().toLowerCase();
    var source = roster();
    // The server also knows who has this parent, email, or phone number.
    var known = {};
    if (q) peopleSearch().hits.forEach(function (hit) { known[hit.id] = true; });
    if (liveDesk()) {
      source = source.filter(function (row) { return row && row.role !== 'parent' && (inView(memberSchoolId(row)) || (peopleWide() && inSide(memberSchoolId(row)) && maySeeSchool(memberSchoolId(row)))); });
    } else if (window.CrmStudio) {
      source = window.CrmStudio.scoped(window.CrmStudio.merged(source), ui.listScope || 'all');
    }
    var leads = ui.peopleView === 'leads';
    return source.filter(function (row) {
      if (row.role === 'parent') return false;
      var isLead = row.status === 'lead' || row.role === 'lead' || row.tag === 'Trial';
      // Trial students are in this list only when the Trial filter asks for them.
      if (leads ? !isLead : isLead && ui.filter !== 'trial' && !(q && ui.filter === 'all' && liveDesk())) return false;
      if (q && !known[row.id] && !memberMatchesQuery(row, q) && String(row.tag || '').toLowerCase().indexOf(q) < 0) return false;
      if (ui.filter === 'active') return row.status === 'active' || row.status === 'past_due';
      if (ui.filter === 'hold') return row.status === 'hold';
      if (ui.filter === 'cancelled') return row.status === 'cancelled' || row.status === 'canceled';
      if (ui.filter === 'expired') return row.card === 'expired';
      if (ui.filter === 'trial') return row.tag === 'Trial' || row.status === 'trial';
      if (ui.filter === 'alex') return row.soldBy === 'Alex Sample';
      return true;
    });
  }

  function blackBeltState(id) {
    store.blackBeltProgress = store.blackBeltProgress || {};
    if (!store.blackBeltProgress[id] && window.CrmRankEvents) {
      store.blackBeltProgress[id] = window.CrmRankEvents.sampleBlackBeltProgress(id);
    }
    if (!store.blackBeltProgress[id]) {
      store.blackBeltProgress[id] = { midterms: [], tournaments: [], stripes: {}, registered: false, team: '', classes: 0 };
    }
    return store.blackBeltProgress[id];
  }

  function blackBeltProgressFor(person) {
    var bag = blackBeltState(person.id);
    var classes = Number(bag.classes) || 0;
    if (person.classesSinceReset != null) classes = Number(person.classesSinceReset) || 0;
    else if (!classes) classes = Number(person.classes) || 0;
    var plan = String(person.plan || '');
    return {
      midterms: bag.midterms,
      tournaments: bag.tournaments,
      stripes: bag.stripes,
      stripeCount: person.stripes,
      registered: bag.registered,
      team: bag.team,
      classes: classes,
      plan: plan,
      planId: person.planId,
      legacy: bag.legacy === true || String(person.planId || '').toLowerCase() === 'legacy' || plan.toLowerCase() === 'legacy',
      tourB: bag.tourB,
      tourC: bag.tourC,
      tourAA: bag.tourAA,
      tournament: bag.tournament,
    };
  }

  function blackBeltGate(person) {
    var canon = window.CrmRankEvents.canonicalForPerson(person);
    return window.CrmRankEvents.blackBeltEligibility({
      canonicalId: canon,
      asOf: store.today,
      rankStartedOn: person.lastPromotionOn || person.rankStartedOn || '',
      progress: blackBeltProgressFor(person),
    });
  }

  function blackBeltList() {
    if (!window.CrmRankEvents) return '';
    var sort = ui.bbSort || 'points-desc';
    var filter = ui.bbFilter || 'all';
    if (uiLib.dataMode() === 'live' && uiLib.token()) {
      if (!ui.bbLiveAt) {
        ui.bbLiveAt = Date.now();
        uiLib.api('/v1/black-belts').then(function (res) {
          ui.bbLive = (res && res.ok && res.body && Array.isArray(res.body.students)) ? res.body.students : [];
          render();
        });
      }
      if (!ui.bbLive) {
        return '<section class="card" id="black-belt-list"><h2>Black belt progress</h2><p class="meta">Loading black belt progress.</p></section>';
      }
      if (ui.bbLive) {
        var liveRows = ui.bbLive.map(function (row) {
          var gate = row.progression || {};
          var time = gate.timeInRank || {};
          return {
            id: row.memberId,
            first: row.firstName,
            last: row.lastName,
            rank: row.canonicalRankId || '',
            school: (uiLib.school(row.locationId) || {}).name || row.locationId,
            points: gate.points,
            pointsTarget: gate.pointsTarget,
            status: gate.status,
            badge: gate.badge,
            timeLabel: time.label,
            earliest: time.earliest,
          };
        });
        return window.CrmRankEvents.blackBeltListHtml({ esc: esc, rows: liveRows, sort: sort, filter: filter });
      }
    }
    var rows = deskPeople().filter(function (person) {
      return person && person.role !== 'parent' && window.CrmRankEvents.countsTournamentCredit(window.CrmRankEvents.canonicalForPerson(person));
    }).map(function (person) {
      var canon = window.CrmRankEvents.canonicalForPerson(person);
      var gate = blackBeltGate(person);
      var time = gate.timeInRank || {};
      return {
        id: person.id,
        first: person.first,
        last: person.last,
        rank: canon,
        rankLabel: window.CrmRankEvents.rankLabel(canon),
        school: (uiLib.school(person.school) || {}).name || person.school,
        points: gate.points,
        pointsTarget: gate.pointsTarget,
        status: gate.status,
        badge: gate.badge,
        timeLabel: time.label,
        earliest: time.earliest,
      };
    });
    return window.CrmRankEvents.blackBeltListHtml({ esc: esc, rows: rows, sort: sort, filter: filter });
  }

  // Rank-progress for COLOR belts (Mini Tiger, Tiger, Songahm color belts — not
  // Red/Black or the degree black belts). Class credits toward the next belt and
  // time in rank, grouped by school. Read-only, sample data.
  function colorBeltProgress() {
    if (!window.CrmScheduler || !window.CrmRankEvents) return '';
    var people = deskPeople().filter(function (p) {
      if (!p || p.role === 'parent') return false;
      var canon = window.CrmRankEvents.canonicalForPerson(p);
      return canon && !window.CrmRankEvents.countsTournamentCredit(canon);
    });
    if (!people.length) return '';
    var bySchool = {};
    var schoolSeen = [];
    people.forEach(function (p) {
      var bar = null;
      try { bar = window.CrmScheduler.progressFor(p, store.today); } catch (err) { bar = null; }
      if (!bar) return;
      var s = (uiLib.school(p.school) || {}).name || p.school || '—';
      if (!bySchool[s]) { bySchool[s] = []; schoolSeen.push(s); }
      bySchool[s].push({ p: p, bar: bar });
    });
    if (!schoolSeen.length) return '';
    schoolSeen.sort();
    var blocks = schoolSeen.map(function (s) {
      var rows = bySchool[s].sort(function (a, b) { return (b.bar.creditPct || 0) - (a.bar.creditPct || 0); }).map(function (row) {
        var bar = row.bar;
        var pct = Math.max(0, Math.min(100, Math.round(bar.creditPct || 0)));
        var ready = bar.ready ? '<span class="cb-ready">Ready to test</span>' : '';
        return '<button type="button" class="rowbtn cb-row" data-act="open" data-id="' + esc(row.p.id) + '">' +
          '<span class="cb-main"><strong>' + esc(row.p.first + ' ' + row.p.last) + '</strong>' +
          '<span class="meta">' + esc((bar.belt || row.p.belt || '') + ' belt · ' + bar.credits + ' of ' + bar.minCredits + ' credits') + '</span></span>' +
          '<span class="cb-bar"><span class="bar" role="progressbar" aria-valuenow="' + esc(bar.credits) + '" aria-valuemin="0" aria-valuemax="' + esc(bar.minCredits) + '"><span style="width:' + pct + '%"></span></span>' + ready + '</span></button>';
      }).join('');
      return '<div class="cb-school"><p class="bb-school-name">' + esc(s) + '</p><div class="stack">' + rows + '</div></div>';
    }).join('');
    return '<section class="card" id="color-belt-progress"><h2>Color-belt progress</h2>' +
      '<p class="meta">Class credits toward the next belt and time in rank, grouped by school. Included with tuition. Sample credits. Preview only.</p>' + blocks + '</section>';
  }

  function loadBlackBeltCard(who) {
    if (!who || uiLib.dataMode() !== 'live' || !uiLib.token()) return;
    if (!/^[0-9a-f-]{36}$/i.test(String(who.id || ''))) return;
    uiLib.api('/v1/members/' + encodeURIComponent(who.id) + '/black-belt').then(function (res) {
      if (!res || !res.ok || !res.body) return;
      ui.bbCards = ui.bbCards || {};
      ui.bbCards[who.id] = res.body.blackBelt;
      if (ui.drawer === who.id) {
        ui.holdScroll = true;
        render();
      }
    });
  }

  function blackBeltPanel(who) {
    if (!who || !window.CrmRankEvents) return '';
    var live = ui.bbCards && ui.bbCards[who.id];
    if (live && live.progression) {
      return window.CrmRankEvents.blackBeltPanelHtml({
        esc: esc,
        personId: who.id,
        canonicalId: live.canonicalRankId || '',
        progression: live.progression,
        progress: { tournaments: live.tournaments || [], stripes: live.stripes || {}, registered: live.registered, classes: live.classesDone },
        tournaments: live.tournaments || [],
        tournamentsCount: live.tournamentsCount,
        midtermScores: live.midtermScores || [],
        classesDone: live.classesDone,
        registered: live.registered,
        approved: live.approved,
        tag: live.tag,
        testDate: live.testDate,
        stripes: live.stripes || {},
        asOf: store.today,
        readOnly: false,
      });
    }
    var canon = window.CrmRankEvents.canonicalForPerson(who);
    if (!window.CrmRankEvents.countsTournamentCredit(canon)) return '';
    return window.CrmRankEvents.blackBeltPanelHtml({
      esc: esc,
      personId: who.id,
      canonicalId: canon,
      asOf: store.today,
      rankStartedOn: who.lastPromotionOn || who.rankStartedOn || '',
      progress: blackBeltProgressFor(who),
    });
  }

  var LIFE_PREVIEW = {
    freeze: 'Freeze recorded (preview).',
    resume: 'Freeze ended (preview).',
    transfer: 'Transfer recorded (preview).',
  };
  var LIFE_DONE = {
    freeze: 'Membership frozen — billing suspended and set to auto-resume.',
    resume: 'Freeze ended — billing resumes.',
  };

  function planChangeCtx() {
    return Object.assign(moneyCtx(), {
      today: store.today, schoolName: function (id) { return uiLib.school(id).name; },
      schools: schoolOptions().filter(function (row) { return row.id !== 'all'; }),
      memberChanged: function (id) { if (ui.drawer === id) loadMemberDesk(findPerson(id)); pullLiveMembers(); },
    });
  }

  function transferDone(body) {
    if (body.idempotent) return 'They are already on that plan. Nothing was changed.';
    if (body.waiting) return 'Saved. The change happens on ' + mpDate(body.effectiveOn) + '. Until then they are billed as they are now.';
    if (!body.billingFollowThrough) return 'Membership moved. No billing schedule was updated, so check how this member is billed.';
    if (!body.nextBillOn) return 'Membership moved. No more bills are scheduled.';
    return 'Membership moved. The next bill is ' + uiLib.money(body.amountCents) + ' on ' + mpDate(body.nextBillOn) + '.';
  }

  // Freeze / resume / transfer on a member's record. Wired to the
  // membership-lifecycle routes; gated OFF (MEMBERSHIP_LIFECYCLE_ENABLED=0) ⇒ preview.
  // A freeze SUSPENDS billing (auto-resume); a transfer repoints the plan. Never charges.
  function lifecycleAction(kind, who, body) {
    var membershipId = who && who.membershipId;
    if (uiLib.dataMode() !== 'live' || !liveSignedIn() || !membershipId) {
      toast('ok', (LIFE_PREVIEW[kind] || 'Updated.') + ' This practice screen did not change the membership, and nothing was charged.');
      ui.lifeForm = '';
      ui.holdScroll = true;
      render();
      return;
    }
    uiLib.api('/v1/memberships/' + encodeURIComponent(membershipId) + '/' + kind, { method: 'POST', body: body || {} }).then(function (res) {
      if (res.status === 503) toast('ok', 'Membership freeze and transfer are turned off. Nothing was changed, and nothing was charged.');
      else if (res.ok) toast('ok', (kind === 'transfer' ? transferDone(res.body || {}) : LIFE_DONE[kind] || 'Updated.') + ' Nothing was charged.');
      else if (res.status === 400 || res.status === 409) toast('bad', (res.body && res.body.error && res.body.error.message) || 'That change was not accepted. Nothing was charged.');
      else toast('bad', 'That change was not saved. Nothing was charged.');
      if (kind !== 'transfer' || res.ok || res.status === 503) ui.lifeForm = '';
      ui.holdScroll = true;
      render();
    });
  }

  function lifecycleSubmit(kind) {
    var who = findPerson(ui.drawer);
    if (kind === 'resume') { lifecycleAction('resume', who, {}); return; }
    if (kind === 'freeze') {
      var read = window.CrmHoldSheet ? window.CrmHoldSheet.read(document) : null;
      var startOn = read ? read.startOn : ((document.getElementById('life-start') || {}).value || '');
      var endOn = read ? read.endOn : ((document.getElementById('life-end') || {}).value || '');
      var indefinite = read ? read.indefinite : false;
      if (!startOn || (!endOn && !indefinite)) { toast('bad', 'Pick a start date, or mark the hold indefinite.'); return; }
      if (endOn && endOn < startOn) { toast('bad', 'The end date must be on or after the start.'); return; }
      var body = read ? {
        startOn: startOn, endOn: indefinite ? null : endOn, indefinite: indefinite, reason: read.reason,
        billingMode: read.billingMode, holdFeeCents: read.holdFeeCents, applyCredit: read.applyCredit,
        extendMembership: read.extendMembership, removeBookingsInWindow: read.removeBookingsInWindow, autoResume: !indefinite,
      } : { startOn: startOn, endOn: endOn, autoResume: true };
      if (who) who.membershipHold = { status: 'active', startOn: startOn, endOn: indefinite ? null : endOn, indefinite: indefinite, reason: body.reason || '', billingMode: body.billingMode || 'keep_day_prorate' };
      lifecycleAction('freeze', who, body);
      return;
    }
    if (kind === 'transfer') {
      // Every message redraws the page, so keep what was typed.
      var move = ui.transferDraft = readTransfer();
      var price = move.price;
      if (!move.planId) { ui.holdScroll = true; toast('bad', 'Pick the new membership.'); return; }
      if (price.trim() && !/^\$?\d[\d,]*(\.\d{1,2})?$/.test(price.trim())) { ui.holdScroll = true; toast('bad', 'Enter the agreed price as dollars and cents, like 120.00.'); return; }
      lifecycleAction('transfer', who, {
        toLocationId: move.locationId, toPlanId: move.planId, effectiveOn: move.effectiveOn, reason: move.reason,
        amountCents: price.trim() ? dollarsToCents(price) : null,
      });
      return;
    }
  }

  function scheduledCancelPanel(who) {
    if (!window.CrmScheduledCancel || !who || who.role === 'parent') return '';
    var id = String(who.id || '');
    var uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
    if (uuid && uiLib.dataMode() === 'live' && uiLib.token()) {
      ui.cancelProfileLoaded = ui.cancelProfileLoaded || {};
      if (!ui.cancelProfileLoaded[id]) {
        ui.cancelProfileLoaded[id] = 'loading';
        uiLib.api('/v1/members/' + encodeURIComponent(id) + '/scheduled-cancel').then(function (res) {
          var got = res.ok && res.body && Array.isArray(res.body.cancels);
          ui.cancelProfileLoaded[id] = got ? 'ready' : 'error';
          var hit = got && res.body.cancels.filter(function (item) { return item.scheduled && item.cancel; })[0];
          if (hit) {
            ui.cancelByMembership = ui.cancelByMembership || {};
            ui.cancelByMembership[id] = hit.cancel;
          }
          if (ui.drawer === id) { ui.holdScroll = true; render(); }
        });
      }
      if (ui.cancelProfileLoaded[id] === 'loading') return '<h2>Cancellation</h2><p class="quiet">Loading…</p>';
      if (ui.cancelProfileLoaded[id] === 'error') return '<h2>Cancellation</h2>' + tryAgainHtml('This did not load, so a cancellation may be scheduled.', 'retry-cancel');
    }
    var row = ui.cancelByMembership && (ui.cancelByMembership[id] || (who.membershipId && ui.cancelByMembership[who.membershipId])) || null;
    // Keeping it asks first, on this card. The server takes the last day off while it is still ahead.
    var step = !uuid || !liveDesk() || !row || !(row.effectiveOn > store.today) ? ''
      : ui.pipeStep && ui.pipeStep.id === id && ui.pipeStep.tx === 'keep' ? window.CrmPipeStep.html(esc, ui, id, store.today)
      : '<button type="button" class="big" data-act="pipe-transition" data-tx="keep" data-id="' + esc(id) + '">Keep the membership</button>';
    return window.CrmScheduledCancel.profileHtml(row, esc, step);
  }

  function cancelsLive() { return uiLib.dataMode() === 'live' && !!uiLib.token(); }

  function cancelsInView(rows) {
    return (rows || []).filter(function (row) { return inView(row.locationId); });
  }

  function loadCancelQueue() {
    if (!cancelsLive() || ui.cancelQueueAsked) return;
    ui.cancelQueueAsked = true;
    ui.cancelsError = '';
    uiLib.api('/v1/hold-cancel-requests').then(function (res) {
      if (res.ok && res.body && Array.isArray(res.body.requests)) ui.cancelQueue = res.body.requests;
      else if (res.ok) ui.cancelQueue = [];
      else ui.cancelsError = 'Hold and cancel requests did not load.';
      render();
    });
  }

  function loadCancelUpcoming() {
    if (!cancelsLive() || ui.cancelUpcomingAsked) return;
    ui.cancelUpcomingAsked = true;
    uiLib.api('/v1/scheduled-cancellations').then(function (res) {
      if (res.ok && res.body && Array.isArray(res.body.cancellations)) ui.cancelUpcoming = res.body.cancellations;
      else if (res.ok) ui.cancelUpcoming = [];
      else ui.cancelsError = 'The cancellation list did not load.';
      render();
    });
  }

  function cancelsPage() {
    if (!window.CrmScheduledCancel) return '';
    if (cancelsLive()) {
      if (!ui.cancelUpcoming) ui.cancelUpcoming = [];
      if (!ui.cancelQueue) ui.cancelQueue = [];
      loadCancelQueue();
      loadCancelUpcoming();
    } else {
      if (!ui.cancelUpcoming) ui.cancelUpcoming = window.CrmScheduledCancel.sampleUpcoming();
      if (!ui.cancelQueue) ui.cancelQueue = window.CrmScheduledCancel.sampleQueue();
    }
    var note = cancelsLive() && ui.cancelsError ? '<p class="quiet" role="alert">' + esc(ui.cancelsError) + '</p>' : '';
    return note + window.CrmScheduledCancel.pageHtml({ esc: esc, upcoming: cancelsInView(ui.cancelUpcoming), queue: cancelsInView(ui.cancelQueue) });
  }

  function holdCancelTodayHtml() {
    if (!window.CrmScheduledCancel || !window.CrmScheduledCancel.todayHtml) return '';
    if (cancelsLive()) {
      if (!ui.cancelQueue) ui.cancelQueue = [];
      loadCancelQueue();
    }
    var queue = cancelsInView(ui.cancelQueue || (cancelsLive() ? [] : window.CrmScheduledCancel.sampleQueue()));
    var html = window.CrmScheduledCancel.todayHtml({ esc: esc, queue: queue });
    if (cancelsLive() && ui.cancelsError && !html) {
      return '<section class="needs-you" aria-label="Holds and cancellations"><h2>Holds &amp; cancellations</h2><p class="quiet" role="alert">' + esc(ui.cancelsError) + '</p></section>';
    }
    return html;
  }

  function withdrawCancelRequest(id) {
    if (uiLib.dataMode() === 'live' && uiLib.token()) {
      uiLib.api('/v1/hold-cancel-requests/' + encodeURIComponent(id) + '/withdraw', { method: 'POST', body: {} }).then(function (res) {
        if (res.ok) toast('ok', 'The cancel was taken back. The next bill is on again.');
        else toast('bad', (res.body && res.body.error && res.body.error.message) || 'That cancel was not taken back.');
        ui.cancelQueueAsked = false;
        ui.cancelUpcomingAsked = false;
        render();
      });
      return;
    }
    var row = (ui.cancelQueue || []).filter(function (item) { return item.id === id; })[0];
    if (row) { row.status = 'withdrawn'; row.canUndo = false; }
    toast('ok', 'Preview only. The cancel was taken back on this page.');
    render();
  }

  function decideCancel(id, decision) {
    var queue = ui.cancelQueue || [];
    var row = queue.filter(function (item) { return item.id === id; })[0];
    if (uiLib.dataMode() === 'live' && uiLib.token()) {
      uiLib.api('/v1/hold-cancel-requests/' + encodeURIComponent(id) + '/decision', { method: 'POST', body: { decision: decision } }).then(function (res) {
        if (res.status === 503) toast('ok', 'The CRM path is off. The form still writes to Firebase. Nothing was saved here.');
        else if (res.ok) toast('ok', (decision === 'approved' ? 'Approved.' : 'Denied.') + ' Nothing was charged.');
        else toast('bad', (res.body && res.body.error && res.body.error.message) || 'That decision was not saved.');
        ui.cancelQueueAsked = false;
        ui.cancelUpcomingAsked = false;
        render();
      });
      return;
    }
    if (row) row.status = decision === 'approved' ? 'approved' : 'denied';
    if (decision === 'approved' && row && row.kind === 'cancel') {
      ui.cancelUpcoming = (ui.cancelUpcoming || []).concat([{
        id: 'preview-' + id,
        locationId: row.locationId,
        effectiveOn: row.requestedOn || row.earliestOn,
        earliestOn: row.earliestOn,
        receivedOn: row.receivedOn,
        status: 'scheduled',
        reason: row.reason,
      }]);
    }
    toast('ok', 'Preview only. The CRM path is off, so this did not write to the CRM or to Firebase.');
    render();
  }

  var SAMPLE_PLANS = [
    { planId: 'sample-4wk', group: 'Standard', name: 'Standard', offered: true, amountCents: 20000, pays: 'every 4 weeks' },
    { planId: 'sample-6mo', group: 'Standard', name: 'Standard', offered: true, amountCents: 110000, pays: 'every 6 months, paid up front' },
  ];
  /** The memberships someone can move to: what that school sells, and old prices only when asked for. */
  function transferPlanSelect(locationId, picked) {
    var list = ui.transferPlans && ui.transferPlans.school === locationId ? ui.transferPlans : null;
    if (uiLib.dataMode() !== 'live') list = { plans: SAMPLE_PLANS };
    else if (!list) list = pullTransferPlans(locationId, false);
    var options = window.CrmEnrollLive.optionsHtml;
    return '<label>New membership<select id="life-plan"><option value="">' + (list.plans ? 'Pick one' : list.failed ? 'Could not load memberships' : 'Loading…') + '</option>' +
      options(list.plans || [], picked) + options(list.old || [], picked, 'Old prices') + '</select></label>' +
      (list.failed ? '<button type="button" class="ghost" data-act="life-plans">Try again</button>' : list.canSeeOld && !list.old ? '<button type="button" class="ghost" data-act="life-plans" data-old="1">Show old prices</button>' : '');
  }
  function pullTransferPlans(locationId, old) {
    var mine = ui.transferPlans = { school: locationId, plans: null, old: null, canSeeOld: false, failed: false };
    uiLib.api('/v1/enroll/plans?for=change&locationId=' + encodeURIComponent(locationId) + (old ? '&old=1' : '')).then(function (res) {
      if (ui.transferPlans !== mine) return;
      if (res.ok && res.body && res.body.plans) { mine.plans = res.body.plans; mine.old = res.body.oldPlans || null; mine.canSeeOld = res.body.canSeeOld === true; }
      else mine.failed = true;
      ui.holdScroll = true;
      render();
    });
    return mine;
  }
  function readTransfer() {
    var value = function (id) { return (document.getElementById(id) || {}).value || ''; };
    return { locationId: value('life-loc'), planId: value('life-plan'), effectiveOn: value('life-eff'), reason: value('life-reason2'), price: value('life-price') };
  }

  function memberLifecyclePanel(who) {
    if (!who || who.role === 'parent') return '';
    // Without the membership this can only pretend. Hold and Resume on the Members list work.
    if (uiLib.dataMode() === 'live' && !who.membershipId) return '';
    var form = ui.lifeForm || '';
    var today = store.today;
    var resumeDefault = rules.addDays(today, 30);
    var draft = ui.transferDraft || { locationId: who.school };
    var picked = function (value, now) { return '<option value="' + esc(value) + '"' + (value === now ? ' selected' : '') + '>'; };
    var locOptions = (data.schools || []).map(function (s) { return picked(s.id, draft.locationId) + esc(s.name) + '</option>'; }).join('');
    var holdState = ui.holdDraft || {};
    var activeHold = (who && who.membershipHold) || (ui.lifeHold && ui.lifeHold[who && who.id]) || null;
    var freezeForm = form === 'freeze' && window.CrmHoldSheet
      ? window.CrmHoldSheet.sheetHtml({
          memberName: who ? (who.first + ' ' + who.last) : 'Member',
          today: today,
          startOn: holdState.startOn || today,
          endOn: holdState.endOn || resumeDefault,
          indefinite: holdState.indefinite === true,
          billingMode: holdState.billingMode || 'keep_day_prorate',
          feeDollars: holdState.feeDollars == null ? '0.00' : holdState.feeDollars,
          applyCredit: holdState.applyCredit !== false,
          extendMembership: holdState.extendMembership !== false,
          removeBookings: holdState.removeBookings !== false,
          reason: holdState.reason || '',
          amountCents: who && who.planCents ? who.planCents : 20900,
          cycle: 'monthly',
          nextBillOn: resumeDefault,
          paidThroughOn: today,
          bookingsInWindow: 1,
          active: activeHold,
          preview: window.CrmHoldSheet.preview({
            startOn: holdState.startOn || today,
            endOn: holdState.indefinite ? '' : (holdState.endOn || resumeDefault),
            indefinite: holdState.indefinite === true,
            billingMode: holdState.billingMode || 'keep_day_prorate',
            amountCents: who && who.planCents ? who.planCents : 20900,
            cycle: 'monthly',
            nextBillOn: resumeDefault,
            paidThroughOn: today,
            holdFeeCents: Math.round((Number(holdState.feeDollars) || 0) * 100),
            applyCredit: holdState.applyCredit !== false,
            extendMembership: holdState.extendMembership !== false,
            bookingsInWindow: holdState.removeBookings === false ? 0 : 1,
          }),
        })
      : '';
    var transferForm = form === 'transfer'
      ? '<div class="card life-form">' +
        '<div class="life-row"><label>To school<select id="life-loc">' + locOptions + '</select></label>' +
        transferPlanSelect(draft.locationId, draft.planId) + '</div>' +
        '<div class="life-row">' +
        '<label>Effective<input id="life-eff" type="date" value="' + esc(draft.effectiveOn || today) + '"></label></div>' +
        '<div class="life-row"><label>Agreed price<input id="life-price" type="text" inputmode="decimal" placeholder="plan price" value="' + esc(draft.price || '') + '"></label>' +
        '<label>Reason<input id="life-reason2" type="text" placeholder="optional" value="' + esc(draft.reason || '') + '"></label></div>' +
        '<p class="meta">Bills from the change date on use the new plan and price. The bill date stays the same, and nothing is charged now.</p>' +
        '<div class="pipe-actions"><button type="button" class="big primary" data-act="life-submit" data-kind="transfer">Transfer membership</button>' +
        '<button type="button" class="ghost" data-act="life-cancel">Cancel</button></div></div>'
      : '';
    var holdBanner = window.CrmUi && window.CrmUi.membershipHoldHtml ? window.CrmUi.membershipHoldHtml(activeHold) : '';
    return '<h2>Membership</h2>' + holdBanner +
      '<div class="card life-card"><div class="split"><div><strong>' + esc(who.plan || 'Membership') + '</strong>' +
      '<span class="meta">' + esc((who.programLabel || who.program || '') + ' · ' + uiLib.school(who.school).name) + '</span></div>' +
      '<span class="badge">' + esc(who.status || 'active') + '</span></div>' +
      '<div class="pipe-actions">' +
      '<button type="button" class="big' + (form === 'freeze' ? ' primary' : '') + '" data-act="life-open" data-form="freeze">Freeze</button>' +
      '<button type="button" class="big' + (form === 'transfer' ? ' primary' : '') + '" data-act="life-open" data-form="transfer">Transfer</button>' +
      '<button type="button" class="big" data-act="life-submit" data-kind="resume">Resume / cancel freeze</button>' +
      '</div>' +
      freezeForm + transferForm +
      (uiLib.dataMode() === 'live' ? '' : '<p class="meta">Freeze and transfer stay on this practice screen. The membership is not changed, and nothing is charged.</p>') +
      '</div>';
  }

  /* ---------------------------------------------------------------------- *
   * Incident reports — a member-record subsection. Log an injury / behavior
   * incident, list the member's incidents, and update follow-up. Backend:
   * POST /v1/incidents · GET /v1/incidents?member= · PATCH /v1/incidents/:id,
   * gated by INCIDENTS_ENABLED (off in this build ⇒ preview, stored on this
   * device only). Records only — it never notifies a guardian or charges.
   * ---------------------------------------------------------------------- */

  var INCIDENT_TYPES = [['injury', 'Injury'], ['behavior', 'Behavior'], ['other', 'Other']];
  var INCIDENT_SEVERITY = [['low', 'Low'], ['medium', 'Medium'], ['high', 'High']];
  var INCIDENT_SEV_TONE = { low: 'ok', medium: 'warn', high: 'bad' };

  // Deterministic sample incidents for one known member, so the section demos with
  // content. Everything a staffer logs here lands in store.incidents and is merged on
  // top. Nothing in this list is real member data.
  var SAMPLE_INCIDENTS = {
    devon: [
      { id: 'inc-sample-1', type: 'injury', severity: 'low', occurredAt: '2026-11-21T22:10:00.000Z',
        description: 'Rolled left ankle during sparring footwork drill. Able to walk it off.',
        actionTaken: 'Iced on the bench for ten minutes, sat out the last round.',
        followUpStatus: 'resolved', guardianNotified: true, createdBy: 'bryan@lvlup.example',
        followups: [{ note: 'Guardian confirmed by text the ankle was fine next morning.', createdAt: '2026-11-22T15:00:00.000Z' }] },
      { id: 'inc-sample-2', type: 'behavior', severity: 'medium', occurredAt: '2026-11-28T23:30:00.000Z',
        description: 'Repeatedly left the mat line and distracted the younger Tigers.',
        actionTaken: 'Quiet reset on the wall, paired with a leadership student for the rest of class.',
        followUpStatus: 'open', guardianNotified: false, createdBy: 'ash@lvlup.example', followups: [] },
    ],
  };

  // A real member id is a UUID; preview roster ids ('devon') are not. Live
  // incident calls only fire for real members.
  function incidentUuid(id) {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(id || ''));
  }
  function incidentLive(id) {
    return uiLib.dataMode() === 'live' && uiLib.token() && incidentUuid(id);
  }

  // Load this member's real incidents once (GET /v1/incidents?member=UUID). Reads
  // need no gate, so the list is real even while INCIDENTS_ENABLED is off.
  function loadIncidentsLive(id) {
    if (!incidentLive(id) || ui.incidentsLoaded[id]) return;
    ui.incidentsLoaded[id] = true;
    uiLib.api('/v1/incidents?member=' + encodeURIComponent(id)).then(function (res) {
      ui.incidentsError = ui.incidentsError || {};
      ui.incidentsError[id] = !(res.ok && res.body && res.body.incidents);
      if (ui.incidentsError[id]) { ui.holdScroll = true; render(); return; }
      if (res.ok && res.body && res.body.incidents) {
        ui.incidentsLive[id] = res.body.incidents.map(function (row) {
          return {
            id: row.id, type: row.type, severity: row.severity, occurredAt: row.occurredAt,
            description: row.description, actionTaken: row.actionTaken,
            followUpStatus: row.followUpStatus, guardianNotified: row.guardianNotified,
            createdBy: row.createdBy, followups: row.followups || [], live: true,
          };
        });
        render();
      }
    });
  }

  function memberIncidents(id) {
    // Live members: real incidents from the backend (loaded once). Preview members
    // keep the on-device sample + anything logged locally.
    if (incidentLive(id)) {
      loadIncidentsLive(id);
      if (ui.incidentsLive[id]) return ui.incidentsLive[id].slice();
      return []; // loading; render empty until the fetch returns
    }
    var stored = (store.incidents && store.incidents[id]) || [];
    var sample = SAMPLE_INCIDENTS[id] || [];
    // Stored (newest first) above the seeded sample.
    return stored.concat(sample);
  }

  function incidentTypeLabel(type) {
    var found = INCIDENT_TYPES.filter(function (t) { return t[0] === type; })[0];
    return found ? found[1] : type;
  }

  function incidentDate(iso) {
    if (!iso) return '';
    try {
      return new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/Chicago', month: 'short', day: 'numeric', year: 'numeric',
      }).format(new Date(iso));
    } catch (err) { return String(iso).slice(0, 10); }
  }

  function incidentCard(row) {
    var open = ui.incidentOpen === row.id;
    var sevTone = INCIDENT_SEV_TONE[row.severity] || '';
    var statusTone = row.followUpStatus === 'resolved' ? 'ok' : 'warn';
    var followups = row.followups || [];
    var followBlock = followups.length
      ? '<div class="inc-followups">' + followups.map(function (f) {
        return '<div class="inc-follow"><span class="meta">' + esc(incidentDate(f.createdAt)) + '</span><p>' + esc(f.note || '') + '</p></div>';
      }).join('') + '</div>'
      : '';
    var editable = String(row.id).indexOf('inc-sample') !== 0;
    var panel = open
      ? '<div class="inc-edit">' +
        (editable
          ? '<div class="inc-edit-row">' +
            '<button type="button" class="chip' + (row.followUpStatus === 'open' ? ' on' : '') + '" data-act="inc-status" data-id="' + esc(row.id) + '" data-status="open">Open</button>' +
            '<button type="button" class="chip' + (row.followUpStatus === 'resolved' ? ' on' : '') + '" data-act="inc-status" data-id="' + esc(row.id) + '" data-status="resolved">Resolved</button>' +
            '</div>' +
            '<label>Add a follow-up note<textarea id="inc-note-' + esc(row.id) + '" rows="2" data-note-for="inc-note ' + esc(row.id) + '" placeholder="What changed, who you spoke with…">' + esc(noteTyped('inc-note ' + row.id) || '') + '</textarea></label>' +
            '<button type="button" class="big primary" data-act="inc-note" data-id="' + esc(row.id) + '">Save follow-up</button>'
          : '<p class="meta">This is a seeded sample incident, so follow-up edits are read-only. Log a new incident to try the flow.</p>') +
        '</div>'
      : '';
    return '<div class="inc-card">' +
      '<div class="split inc-head"><div class="inc-tags">' +
      '<span class="badge">' + esc(incidentTypeLabel(row.type)) + '</span>' +
      '<span class="badge ' + sevTone + '">' + esc((INCIDENT_SEVERITY.filter(function (s) { return s[0] === row.severity; })[0] || ['', row.severity])[1]) + '</span>' +
      '<span class="badge ' + statusTone + '">' + (row.followUpStatus === 'resolved' ? 'Resolved' : 'Follow-up open') + '</span>' +
      '</div><span class="meta">' + esc(incidentDate(row.occurredAt)) + '</span></div>' +
      '<p class="inc-desc">' + esc(row.description || '') + '</p>' +
      (row.actionTaken ? '<p class="meta inc-action"><strong>Action taken:</strong> ' + esc(row.actionTaken) + '</p>' : '') +
      '<p class="meta">Guardian notified: ' + (row.guardianNotified ? 'Yes' : 'No') + (row.createdBy ? ' · logged by ' + esc(row.createdBy) : '') + '</p>' +
      followBlock +
      '<div class="inc-card-foot"><button type="button" class="textbtn" data-act="inc-open" data-id="' + esc(row.id) + '">' + (open ? 'Close' : 'Update follow-up') + '</button></div>' +
      panel +
      '</div>';
  }

  /** What is typed in a new report is kept for its student until it is saved or closed, like a note. */
  function incidentKeys(id) { return ['inc-desc ' + id, 'inc-action ' + id]; }
  function incidentTyped(id) { return !!id && incidentKeys(id).some(function (key) { return !!(noteTyped(key) || '').trim(); }); }
  function incidentPicks(id) {
    ui.incidentPicks = ui.incidentPicks || {};
    return ui.incidentPicks[id] = ui.incidentPicks[id] || { type: 'injury', severity: 'low', guardian: false, occurred: store.today };
  }
  function incidentDone(id) {
    incidentKeys(id).forEach(function (key) { noteDone(key); });
    if (ui.incidentPicks) delete ui.incidentPicks[id];
    if (ui.drawer === id) ui.incidentForm = false;
  }

  function incidentForm(who) {
    if (!ui.incidentForm && !incidentTyped(who.id)) {
      return '<button type="button" class="big" data-act="inc-log-open">Log an incident</button>';
    }
    var picks = incidentPicks(who.id);
    var typeSel = '<select id="inc-type">' + INCIDENT_TYPES.map(function (t) {
      return '<option value="' + t[0] + '"' + (picks.type === t[0] ? ' selected' : '') + '>' + esc(t[1]) + '</option>';
    }).join('') + '</select>';
    var sevSel = '<select id="inc-severity">' + INCIDENT_SEVERITY.map(function (s) {
      return '<option value="' + s[0] + '"' + (picks.severity === s[0] ? ' selected' : '') + '>' + esc(s[1]) + '</option>';
    }).join('') + '</select>';
    return '<div class="card inc-form">' +
      '<div class="inc-form-row"><label>Type' + typeSel + '</label><label>Severity' + sevSel + '</label></div>' +
      '<label>Occurred<input id="inc-occurred" type="date" value="' + esc(picks.occurred) + '"></label>' +
      '<label>What happened<textarea id="inc-desc" rows="3" data-note-for="' + esc(incidentKeys(who.id)[0]) + '" placeholder="Describe the incident">' + esc(noteTyped(incidentKeys(who.id)[0]) || '') + '</textarea></label>' +
      '<label>Action taken<textarea id="inc-action" rows="2" data-note-for="' + esc(incidentKeys(who.id)[1]) + '" placeholder="What you did at the time (optional)">' + esc(noteTyped(incidentKeys(who.id)[1]) || '') + '</textarea></label>' +
      '<label class="inc-check"><input type="checkbox" id="inc-guardian"' + (picks.guardian ? ' checked' : '') + '> Guardian notified</label>' +
      '<div class="pipe-actions"><button type="button" class="big primary" data-act="inc-save">Save incident</button>' +
      '<button type="button" class="ghost" data-act="inc-cancel">Cancel</button></div>' +
      '<p class="meta">' + (incidentLive(who.id) || liveDesk()
        ? 'Saving a report does not message the parent. Call them if they need to know.'
        : 'Incident reports are gated off (<code>INCIDENTS_ENABLED=0</code>). This preview stores the record on this device and notifies no one.') + '</p>' +
      '</div>';
  }

  // ---------------------------------------------------------------------------
  // Self-service card-update link — a member-record control under Upcoming payment.
  // Staff issue a tokenized link the member opens to replace the card on file at the
  // processor's hosted form. Backend: POST /v1/card-update-links · GET
  // /v1/card-update-links?memberId=. Reads are ungated; issuing is gated by
  // CARD_UPDATE_LINKS_ENABLED. No card data ever flows through this UI.
  // ---------------------------------------------------------------------------
  function cardLinkUuid(id) {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(id || ''));
  }
  function cardLinkLive(id) {
    return uiLib.dataMode() === 'live' && uiLib.token() && cardLinkUuid(id);
  }
  // The member-facing URL for a link: the card page next to this one.
  function cardLinkHref(l) {
    var token = l && l.token ? l.token : '';
    try {
      return new URL((location.pathname.indexOf('/preview/') !== -1 ? '' : 'preview/') + 'card-update.html?t=' + encodeURIComponent(token), location.href).href;
    } catch (err) { return (l && l.path) || ''; }
  }
  function loadCardLinksLive(id) {
    if (!cardLinkLive(id) || ui.cardLinksLoaded[id]) return;
    ui.cardLinksLoaded[id] = true;
    uiLib.api('/v1/card-update-links?memberId=' + encodeURIComponent(id)).then(function (res) {
      ui.cardLinksError[id] = !(res.ok && res.body && Array.isArray(res.body.links));
      if (!ui.cardLinksError[id]) ui.cardLinks[id] = res.body.links;
      if (ui.drawer === id) { ui.holdScroll = true; render(); }
    });
  }
  function cardLinkDate(iso) {
    if (!iso) return '';
    try {
      return new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric' }).format(new Date(iso));
    } catch (err) { return String(iso).slice(0, 10); }
  }
  function cardLinkStatusTone(status) {
    return status === 'used' ? 'ok' : status === 'expired' || status === 'void' ? 'warn' : '';
  }
  function cardUpdateLinkPanel(who) {
    if (!who || who.role === 'parent' || (liveDesk() && !ui.cardUpdateLinksOn) || !can('billing', who.school)) return '';
    if (cardLinkLive(who.id)) loadCardLinksLive(who.id);
    var links = (cardLinkLive(who.id) ? (ui.cardLinks[who.id] || []) : []).slice();
    var fresh = ui.cardLinkNew[who.id];
    var freshBlock = fresh
      ? '<div class="card cardlink-fresh"><div class="meta">Share this link with ' + esc(who.first) + '</div>' +
        '<code class="cardlink-url">' + esc(cardLinkHref(fresh)) + '</code>' +
        '<button type="button" class="big" data-act="cardlink-copy" data-url="' + esc(cardLinkHref(fresh)) + '">Copy link</button></div>'
      : '';
    var list = links.length
      ? '<div class="cardlink-list">' + links.map(function (l) {
        return '<div class="split cardlink-row"><span class="badge ' + cardLinkStatusTone(l.status) + '">' + esc(l.status) + '</span>' +
          '<span class="meta">issued ' + esc(cardLinkDate(l.createdAt)) + ' · expires ' + esc(cardLinkDate(l.expiresAt)) + '</span>' +
          (l.status === 'pending' ? '<button type="button" class="textbtn" data-act="cardlink-copy" data-url="' + esc(cardLinkHref(l)) + '">Copy</button>' : '<span></span>') +
          '</div>';
      }).join('') + '</div>'
      : cardLinkLive(who.id) && ui.cardLinksError[who.id] ? tryAgainHtml('Earlier links did not load.', 'retry-cardlinks')
      : cardLinkLive(who.id) && !ui.cardLinks[who.id] ? '<p class="quiet">Loading links…</p>'
      : '<p class="quiet">No card-update links yet.</p>';
    var sendBusy = ui.cardLinkSendBusy || ui.cardLinkBusy;
    var gateNote = ui.cardUpdateLinksOn
      ? (liveDesk() ? 'Late texts wait until morning. A family that opted out is skipped.' : 'Card-update links are on. A send uses the school email and text settings, quiet hours, and opt-outs.')
      : (cardLinkLive(who.id) || liveDesk()
        ? 'Card links are turned off. Ask an administrator.'
        : 'This preview makes a sample link on this device only.');
    return '<h2>Card-update link</h2>' +
      '<div class="card">' +
      '<p class="meta">Send ' + esc(who.first) + ' a secure link to replace the payment method on file. They enter it with the processor — it never passes through here.</p>' +
      freshBlock + list +
      '<div class="cardlink-actions">' +
      '<button type="button" class="big" data-act="cardlink-copy-active" data-id="' + esc(who.id) + '"' + (sendBusy ? ' disabled' : '') + '>Copy link</button>' +
      '<button type="button" class="big" data-act="cardlink-send" data-id="' + esc(who.id) + '" data-channel="email"' + (sendBusy ? ' disabled' : '') + '>Send email</button>' +
      '<button type="button" class="big" data-act="cardlink-send" data-id="' + esc(who.id) + '" data-channel="sms"' + (sendBusy ? ' disabled' : '') + '>Send text</button>' +
      '<button type="button" class="big primary" data-act="cardlink-send" data-id="' + esc(who.id) + '" data-channel="both"' + (sendBusy ? ' disabled' : '') + '>' + (ui.cardLinkSendBusy ? 'Sending…' : 'Send both') + '</button>' +
      '</div>' +
      '<button type="button" class="textbtn" data-act="cardlink-create" data-id="' + esc(who.id) + '"' + (ui.cardLinkBusy ? ' disabled' : '') + '>' + (ui.cardLinkBusy ? 'Creating…' : 'Create a fresh link') + '</button>' +
      '<p class="meta">' + gateNote + '</p>' +
      '</div>';
  }
  function createCardLink(who) {
    if (!who || !who.id || ui.cardLinkBusy) return;
    if (cardLinkLive(who.id)) {
      ui.cardLinkBusy = true; render();
      uiLib.api('/v1/card-update-links', { method: 'POST', body: { memberId: who.id } }).then(function (res) {
        ui.cardLinkBusy = false;
        if (res.ok && res.body && res.body.link) {
          ui.cardLinkNew[who.id] = res.body.link;
          ui.cardLinksLoaded[who.id] = false; // re-pull the list so it shows the new row
          toast('ok', 'Card-update link created.');
        } else if (res.ok && res.body && res.body.disabled) {
          toast('ok', 'Card-update links are off. Nothing was saved.');
        } else {
          toast('bad', (res.body && res.body.error && res.body.error.message) || 'Could not create a link.');
        }
        render();
      });
      return;
    }
    // Preview mode: a sample token on this device only, so the flow demos.
    var token = 'demo' + Math.random().toString(36).slice(2, 12) + Math.random().toString(36).slice(2, 12);
    ui.cardLinkNew[who.id] = { token: token, status: 'pending' };
    toast('ok', 'Sample card-update link created (preview only).');
    render();
  }
  function copyCardLink(url) {
    if (!url) return;
    var done = function () { toast('ok', 'Link copied.'); };
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(url).then(done, function () { toast('ok', 'Select and copy: ' + url); });
        return;
      }
    } catch (err) { /* fall through */ }
    toast('ok', 'Select and copy: ' + url);
  }
  function activeCardLink(who) {
    if (!who) return null;
    if (ui.cardLinkNew[who.id] && ui.cardLinkNew[who.id].status !== 'used') return ui.cardLinkNew[who.id];
    var links = ui.cardLinks[who.id] || [];
    for (var i = 0; i < links.length; i++) if (links[i].status === 'pending') return links[i];
    return null;
  }
  function copyActiveCardLink(who) {
    var link = activeCardLink(who);
    if (link) { copyCardLink(cardLinkHref(link)); return; }
    if (!who || !cardLinkLive(who.id)) { toast('ok', 'Create a link first.'); return; }
    ui.cardLinkBusy = true; render();
    uiLib.api('/v1/card-update-links', { method: 'POST', body: { memberId: who.id } }).then(function (res) {
      ui.cardLinkBusy = false;
      if (res.ok && res.body && res.body.link) {
        ui.cardLinkNew[who.id] = res.body.link;
        ui.cardLinksLoaded[who.id] = false;
        copyCardLink(cardLinkHref(res.body.link));
      } else if (res.ok && res.body && res.body.disabled) toast('ok', 'Card-update links are off. Nothing was saved.');
      else toast('bad', (res.body && res.body.error && res.body.error.message) || 'Could not create a link.');
      render();
    });
  }
  function sendCardLink(who, channel) {
    if (!who || !who.id || ui.cardLinkSendBusy) return;
    if (!cardLinkLive(who.id)) { toast('ok', 'Sending a card-update link is live-data only.'); return; }
    ui.cardLinkSendBusy = true; render();
    uiLib.api('/v1/card-update-links/send', { method: 'POST', body: { memberId: who.id, channel: channel } }).then(function (res) {
      ui.cardLinkSendBusy = false;
      if (res.ok && res.body && res.body.link) {
        ui.cardLinkNew[who.id] = res.body.link;
        ui.cardLinksLoaded[who.id] = false;
        var email = res.body.email || {};
        var text = res.body.text || {};
        var bits = [];
        if (channel === 'email' || channel === 'both') bits.push(email.status === 'sent' ? 'Email sent' : ('Email ' + (email.reason || email.status || 'not sent')));
        if (channel === 'sms' || channel === 'both') bits.push(text.status === 'sent' || text.status === 'deferred' ? (text.status === 'deferred' ? 'Text queued until quiet hours end' : 'Text sent') : ('Text ' + (text.reason || text.status || 'not sent')));
        toast(email.status === 'sent' || text.status === 'sent' || text.status === 'deferred' ? 'ok' : 'bad', bits.join('. ') + '.');
      } else if (res.ok && res.body && res.body.disabled) toast('ok', 'Card-update links are off. Nothing was sent.');
      else toast('bad', (res.body && res.body.error && res.body.error.message) || 'Could not send the link.');
      render();
    });
  }

  // ---------------------------------------------------------------------------
  // Flexible payments — cards on file + an installment-plan builder, on the member
  // drawer. Backend: GET/POST /v1/payment-methods, /v1/installment-plans. Reads are
  // ungated; adding a card or saving a plan is gated (CARD_ON_FILE_ENABLED /
  // INSTALLMENTS_ENABLED). No card number ever flows through this UI, and a plan only
  // schedules future amounts — nothing charges.
  // ---------------------------------------------------------------------------
  function payLive(id) {
    return uiLib.dataMode() === 'live' && uiLib.token() && cardLinkUuid(id);
  }
  function loadPaymentMethodsLive(id) {
    if (!payLive(id) || ui.pmLoaded[id]) return;
    ui.pmLoaded[id] = true;
    uiLib.api('/v1/payment-methods?memberId=' + encodeURIComponent(id)).then(function (res) {
      ui.pmError = ui.pmError || {};
      if (res.ok && res.body && res.body.methods) { ui.pmLiveData[id] = res.body.methods; ui.pmDrafts = res.body.gymdeskDrafts === true ? 'gymdesk' : res.body.tuitionDrafted === false ? 'none' : ''; ui.pmPayers[id] = res.body.payers || []; ui.pmError[id] = false; }
      else ui.pmError[id] = true;
      ui.holdScroll = true;
      render();
    });
  }
  // Even split mirroring the backend builder (remainder on the first payment).
  function buildScheduleLocal(totalCents, count, cadence) {
    count = Math.max(2, Math.min(24, count | 0));
    var base = Math.floor(totalCents / count), rem = totalCents - base * count;
    var out = [], d = new Date();
    for (var i = 0; i < count; i++) {
      var due = new Date(d.getTime());
      if (cadence === 'weekly') due.setDate(d.getDate() + 7 * i);
      else if (cadence === 'biweekly') due.setDate(d.getDate() + 14 * i);
      else due.setMonth(d.getMonth() + i);
      out.push({ seq: i + 1, dueDate: due.toISOString().slice(0, 10), amountCents: base + (i === 0 ? rem : 0) });
    }
    return out;
  }
  function paymentToolsPanel(who) {
    if (!who || who.role === 'parent' || !(can('pos', who.school) || can('billing', who.school))) return '';
    if (payLive(who.id)) loadPaymentMethodsLive(who.id);
    var cards = (payLive(who.id) ? (ui.pmLiveData[who.id] || []) : []).slice();

    var cardList = !cards.length && ui.pmError && ui.pmError[who.id] ? '<p class="info-error" role="alert">Saved payment methods did not load.</p><button type="button" class="big" data-act="retry-payments" data-id="' + esc(who.id) + '">Try again</button>'
      : !cards.length && payLive(who.id) && !ui.pmLiveData[who.id] ? '<p class="quiet">Loading payment methods…</p>'
      : window.CrmWallet ? window.CrmWallet.listHtml(esc, cards, ui.pmDrafts, !can('billing', who.school)) : '';

    // Plan builder preview (client-side math).
    var totalCents = Math.round((parseFloat(ui.planTotal) || 0) * 100);
    var preview = totalCents > 0 ? buildScheduleLocal(totalCents, ui.planCount, ui.planCadence) : [];
    var previewHtml = preview.length
      ? '<div class="plan-preview">' + preview.map(function (r) {
        return '<div class="split"><span class="meta">' + esc(r.dueDate) + '</span><strong>' + esc(uiLib.money(r.amountCents)) + '</strong></div>';
      }).join('') + '</div>'
      : '<p class="quiet">Enter a total to preview a plan.</p>';

    var cad = [['monthly', 'Monthly'], ['biweekly', 'Every 2 weeks'], ['weekly', 'Weekly']];

    var cardGate = ui.cardOnFileOn
      ? 'Card and account numbers go straight to Authorize.net and are never saved here. Adding one charges nothing.'
      : 'Payment methods cannot be added right now.';
    return '<h2>Payments</h2>' + (can('pos', who.school) && mayCash() ? manualPaymentCard(who) : '') +
      '<div class="card"><div class="meta">Payment methods on file</div>' + cardList +
      (!can('billing', who.school) ? '' : '<button type="button" class="big primary" data-act="pm-add" data-id="' + esc(who.id) + '"' + (ui.payBusy ? ' disabled' : '') + '>Add a payment method</button>' +
      '<p class="meta">' + cardGate + '</p>') + '</div>' +
      paymentMethodSheet(who) + (window.CrmWallet ? window.CrmWallet.sheetHtml(esc, ui, who.id) : '') +
      (payLive(who.id) && window.CrmUpgradeDesk ? window.CrmUpgradeDesk.html(Object.assign(moneyCtx(), { owner: ui.actorOwner === true }), who, cards, (ui.memberDesk || {})[who.id]) : '') +
      (payLive(who.id) && window.CrmPlanDesk ? window.CrmPlanDesk.html(moneyCtx(), who, cards) : liveDesk() ? '' : '<div class="card plan-build"><div class="meta">Payment plan</div>' +
      '<div class="plan-fields">' +
      '<label>Total $<input id="plan-total" inputmode="decimal" value="' + esc(ui.planTotal) + '" data-act="plan-field" data-field="total"></label>' +
      '<label>Payments<input id="plan-count" inputmode="numeric" value="' + esc(String(ui.planCount)) + '" data-act="plan-field" data-field="count"></label>' +
      '<label>Cadence<select id="plan-cadence" data-act="plan-field" data-field="cadence">' + cad.map(function (c) {
        return '<option value="' + c[0] + '"' + (ui.planCadence === c[0] ? ' selected' : '') + '>' + esc(c[1]) + '</option>';
      }).join('') + '</select></label>' +
      '</div>' + previewHtml +
      '<button type="button" class="big primary" data-act="plan-save" data-id="' + esc(who.id) + '"' + (ui.payBusy || !preview.length ? ' disabled' : '') + '>Save payment plan</button>' +
      '<p class="meta">A plan schedules future amounts only — it never charges.</p></div>');
  }
  /** Two people who pay separately, or nobody for every other family. */
  function payersOf(id) { return ui.pmPayers[id] || []; }
  function paymentMethodSheet(who) {
    if (!who || !ui.pmSheet || ui.pmSheet.memberId !== who.id) return '';
    var sheet = ui.pmSheet;
    var kind = sheet.kind === 'bank' ? 'bank' : 'card';
    var accept = sheet.accept || {};
    var missingKey = accept.loaded && !accept.clientKeyConfigured;
    var fields = kind === 'bank'
      ? '<label>Name on account<input id="pm-bank-name" autocomplete="name"></label>' +
        '<label>Routing number<input id="pm-bank-routing" inputmode="numeric" autocomplete="off" maxlength="9"></label>' +
        '<label>Account number<input id="pm-bank-account" inputmode="numeric" autocomplete="off" maxlength="17"></label>' +
        '<label>Account type<select id="pm-bank-type"><option value="checking">Checking</option><option value="savings">Savings</option></select></label>'
      : '<label>Card number<input id="pm-card-pan" inputmode="numeric" autocomplete="cc-number" maxlength="19"></label>' +
        '<div class="pm-sheet-row"><label>Expiry<input id="pm-card-exp" inputmode="numeric" autocomplete="cc-exp" placeholder="MM/YY" maxlength="9"></label>' +
        '<label>Code<input id="pm-card-cvv" inputmode="numeric" autocomplete="cc-csc" maxlength="4"></label></div>';
    return '<div class="sheet pm-sheet"><button type="button" class="sheet-back" data-act="pm-sheet-close" aria-label="Close"></button>' +
      '<div class="panel" role="dialog" aria-modal="true" aria-label="Add a payment method">' +
      '<h2>Add a payment method</h2>' +
      '<p class="lede">Add a card or bank account for ' + esc(who.first) + '. The numbers go straight to Authorize.net and are never saved here.</p>' +
      '<div class="pm-kind" role="group" aria-label="Payment method type">' +
      '<button type="button" class="chip' + (kind === 'card' ? ' on' : '') + '" data-act="pm-kind" data-kind="card">Credit / debit card</button>' +
      '<button type="button" class="chip' + (kind === 'bank' ? ' on' : '') + '" data-act="pm-kind" data-kind="bank">ACH bank account</button>' +
      '</div>' +
      (missingKey
        ? '<p class="note">' + esc(accept.message || 'The card form could not be loaded. Close this and try again.') + '</p>'
        : (accept.loaded ? fields : '<p class="quiet" role="status">Loading the secure form.</p>')) +
      '<label class="pm-default"><input type="checkbox" id="pm-set-default"' + (sheet.setAsDefault !== false ? ' checked' : '') + '> Set as default</label>' +
      (payersOf(who.id).length ? '<label>Whose is it?<select id="pm-owner"><option value="">Choose</option>' + payersOf(who.id).map(function (row) {
        return '<option value="' + esc(row.guardianId) + '"' + (sheet.owner === row.guardianId ? ' selected' : '') + '>' + esc(row.name) + '</option>';
      }).join('') + '</select></label><p class="meta">For tuition, it is used only for this person’s share.</p>' : '') +
      (sheet.error ? '<p class="bad">' + esc(sheet.error) + '</p>' : '') +
      '<div class="pipe-actions"><button type="button" class="big primary" data-act="pm-sheet-save"' + (ui.payBusy || !accept.clientKeyConfigured ? ' disabled' : '') + '>' + (ui.payBusy ? 'Saving…' : 'Save payment method') + '</button>' +
      '<button type="button" class="ghost" data-act="pm-sheet-close">Cancel</button></div>' +
      '</div></div>';
  }
  /** Accept.js loads a second script. Until that one is in, its dispatchData only returns an error. */
  function whenAcceptReady(stub, resolve, reject) {
    var tries = 0;
    (function check() {
      if (window.Accept && window.Accept.dispatchData !== stub) { resolve(window.Accept); return; }
      if ((tries += 1) > 100) { reject(new Error('The secure card form did not load. Check the connection and try again.')); return; }
      setTimeout(check, 100);
    })();
  }
  function loadAcceptJs(environment) {
    return new Promise(function (resolve, reject) {
      var live = environment === 'live';
      var src = live ? 'https://js.authorize.net/v1/Accept.js' : 'https://jstest.authorize.net/v1/Accept.js';
      if (window.Accept && typeof window.Accept.dispatchData === 'function' && window.Accept.__lvlupEnv === environment) { resolve(window.Accept); return; }
      var existing = document.getElementById('accept-js-staff');
      if (existing) existing.parentNode.removeChild(existing);
      var s = document.createElement('script');
      s.id = 'accept-js-staff';
      s.src = src;
      s.charset = 'utf-8';
      s.onload = function () {
        whenAcceptReady(window.Accept && window.Accept.dispatchData, function (Accept) {
          Accept.__lvlupEnv = environment;
          resolve(Accept);
        }, reject);
      };
      s.onerror = function () { reject(new Error('The secure card form did not load. Check the connection and try again.')); };
      document.head.appendChild(s);
    });
  }
  function openPaymentMethodSheet(who) {
    if (!who || !who.id) return;
    if (!payLive(who.id)) { toast('ok', 'Add a payment method is live-data only (preview is read-only here).'); return; }
    ui.pmSheet = { memberId: who.id, kind: 'card', setAsDefault: true, error: '', accept: { loaded: false } };
    ui.holdScroll = true;
    render();
    uiLib.api('/v1/payment-methods/accept-config?memberId=' + encodeURIComponent(who.id)).then(function (res) {
      if (!ui.pmSheet || ui.pmSheet.memberId !== who.id) return;
      ui.pmSheet.accept = {
        loaded: true,
        clientKey: res.body && res.body.clientKey,
        apiLoginId: res.body && res.body.apiLoginId,
        environment: (res.body && res.body.environment) || 'sandbox',
        clientKeyConfigured: !!(res.body && res.body.clientKeyConfigured),
        message: res.body && res.body.message,
      };
      render();
    });
  }
  /** Carries what was typed across a redraw, so an error or a refresh does not empty the form. Never saved. */
  var PM_FIELDS = ['pm-card-pan', 'pm-card-exp', 'pm-card-cvv', 'pm-bank-name', 'pm-bank-routing', 'pm-bank-account', 'pm-bank-type', 'pm-owner', 'pm-set-default'];
  function readPaymentFields() {
    var active = document.activeElement;
    return { focus: active && PM_FIELDS.indexOf(active.id) >= 0 ? active.id : '', rows: PM_FIELDS.map(function (id) {
      var el = document.getElementById(id);
      return el ? [id, el.value, el.checked] : null;
    }).filter(Boolean) };
  }
  function restorePaymentFields(typed) {
    typed.rows.forEach(function (row) {
      var el = document.getElementById(row[0]);
      if (!el) return;
      if (row[0] === 'pm-set-default') el.checked = row[2]; else el.value = row[1];
    });
    var focused = typed.focus && document.getElementById(typed.focus);
    if (focused) focused.focus();
  }
  function clearSensitivePaymentFields() {
    ['pm-card-pan', 'pm-card-cvv', 'pm-bank-account', 'pm-bank-routing'].forEach(function (id) {
      var el = document.getElementById(id);
      if (el) el.value = '';
    });
  }
  /** 1229, 12/29, 12 / 2029 and 122029 are all December 2029. Null when it is not a month and a year. */
  function readExpiry(text) {
    var clean = String(text || '').replace(/\s/g, '');
    var m = clean.match(/^(\d{1,2})[\/.-](\d{2}|\d{4})$/) || clean.match(/^(\d{2})(\d{2}|\d{4})$/) || clean.match(/^(\d)(\d{2})$/);
    if (!m || Number(m[1]) < 1 || Number(m[1]) > 12) return null;
    return { month: ('0' + m[1]).slice(-2), year: m[2].length === 2 ? '20' + m[2] : m[2] };
  }
  /** Puts the slash in while the date is typed. What was already typed with a slash is left alone. */
  function typeExpiry(box) {
    var text = box.value;
    var digits = text.replace(/\D/g, '');
    if (text.indexOf('/') >= 0 || !/^\d+$/.test(text)) return;
    if (digits.length === 1 && digits > '1') box.value = '0' + digits + '/';
    else if (digits.length > 2) box.value = digits.slice(0, 2) + '/' + digits.slice(2, 6);
  }
  function savePaymentMethodSheet() {
    var sheet = ui.pmSheet;
    if (!sheet || ui.payBusy) return;
    var who = findPerson(sheet.memberId);
    if (!who) return;
    var accept = sheet.accept || {};
    if (!accept.clientKeyConfigured) {
      sheet.error = accept.message || 'The card form is still loading.';
      render();
      return;
    }
    var setDefaultEl = document.getElementById('pm-set-default');
    sheet.setAsDefault = !setDefaultEl || setDefaultEl.checked;
    var ownerEl = document.getElementById('pm-owner');
    if (ownerEl) sheet.owner = ownerEl.value;
    if (payersOf(who.id).length && !sheet.owner) { sheet.error = 'Choose whose it is.'; render(); return; }
    var kind = sheet.kind === 'bank' ? 'bank' : 'card';
    var payload;
    if (kind === 'bank') {
      var routing = ((document.getElementById('pm-bank-routing') || {}).value || '').replace(/\D/g, '');
      var account = ((document.getElementById('pm-bank-account') || {}).value || '').replace(/\D/g, '');
      var nameOnAccount = ((document.getElementById('pm-bank-name') || {}).value || '').trim();
      var accountType = ((document.getElementById('pm-bank-type') || {}).value || 'checking');
      if (routing.length !== 9 || account.length < 4 || !nameOnAccount) {
        sheet.error = 'Enter the routing number, account number, and name on the account.';
        render();
        return;
      }
      payload = { bankData: { routingNumber: routing, accountNumber: account, nameOnAccount: nameOnAccount, accountType: accountType } };
    } else {
      var pan = ((document.getElementById('pm-card-pan') || {}).value || '').replace(/[ -]/g, '');
      var expRaw = ((document.getElementById('pm-card-exp') || {}).value || '').trim();
      var cvv = ((document.getElementById('pm-card-cvv') || {}).value || '').trim();
      var exp = readExpiry(expRaw);
      if (pan.length < 12 || !exp || cvv.length < 3) {
        sheet.error = pan.length < 12 || cvv.length < 3 || !expRaw ? 'Enter the card number, expiry, and code.' : 'Enter the expiry as month and year, like 12/29.';
        render();
        return;
      }
      payload = { cardData: { cardNumber: pan, month: exp.month, year: exp.year, cardCode: cvv } };
    }
    ui.payBusy = true; sheet.error = ''; render();
    loadAcceptJs(accept.environment).then(function (Accept) {
      return new Promise(function (resolve, reject) {
        var secureData = { authData: { clientKey: accept.clientKey, apiLoginID: accept.apiLoginId } };
        if (payload.cardData) secureData.cardData = payload.cardData;
        if (payload.bankData) secureData.bankData = payload.bankData;
        Accept.dispatchData(
          secureData,
          function (response) {
            clearSensitivePaymentFields();
            if (response && response.messages && response.messages.resultCode === 'Ok' && response.opaqueData) resolve(response.opaqueData);
            else reject(new Error((response && response.messages && response.messages.message && response.messages.message[0] && response.messages.message[0].text) || 'Could not tokenize that payment method.'));
          }
        );
      });
    }).then(function (opaqueData) {
      return uiLib.api('/v1/payment-methods', { method: 'POST', body: Object.assign({ memberId: who.id, opaqueData: opaqueData, methodType: kind, setAsDefault: sheet.setAsDefault },
        // A new card can have the old number, and then only its date changes.
        payload.cardData ? { expMonth: Number(payload.cardData.month), expYear: Number(payload.cardData.year) } : {}, sheet.owner ? { guardianId: sheet.owner } : {}) });
    }).then(function (res) {
      ui.payBusy = false;
      if (res.ok && res.body && res.body.disabled) {
        sheet.error = 'Adding a payment method is off. Nothing was saved.';
      } else if (res.ok && res.body && res.body.method) {
        ui.pmSheet = null;
        ui.pmLoaded[who.id] = false;
        if (sheet.owner && window.CrmSplitPay) window.CrmSplitPay.load(moneyCtx(), who.id);
        if (res.body.needsDate) {
          ui.walletSheet = { kind: 'edit', memberId: who.id, card: Object.assign({}, res.body.method, { id: res.body.needsDate }), note: res.body.message };
        } else toast('ok', res.body.alreadySaved && res.body.message ? res.body.message : 'Payment method saved.' + (res.body.message ? ' ' + res.body.message : ''));
      } else {
        sheet.error = (res.body && res.body.error && res.body.error.message) || 'Could not save that payment method.';
      }
      render();
    }).catch(function (err) {
      clearSensitivePaymentFields();
      ui.payBusy = false;
      if (ui.pmSheet) ui.pmSheet.error = (err && err.message) || 'Could not save that payment method.';
      render();
    });
  }
  function addCardOnFile(who) {
    openPaymentMethodSheet(who);
  }
  // ---------------------------------------------------------------------------
  // Cash and check payments — money taken in person. Record-only: never charges a
  // card. The member panel and the walk-in sheet share one card. Each keeps its own
  // form, so an amount typed for one person never carries over to the next.
  // Gated on the server by MANUAL_PAYMENTS_ENABLED.
  // ---------------------------------------------------------------------------
  var MP_WALKIN = 'walkin';
  function mpForm(key) {
    if (!ui.mpForms[key]) ui.mpForms[key] = { method: 'cash', amount: '', category: null, checkNo: '', note: '', once: '', paidOn: null, shownOn: '', locationId: null, dupes: null, status: null, payer: '', payers: null, covers: '', share: null };
    return ui.mpForms[key];
  }
  function mpSchools() {
    return schoolOptions().filter(function (row) { return row.id !== 'all'; });
  }
  function mpWalkinSchool() {
    var form = mpForm(MP_WALKIN);
    if (form.locationId != null) return form.locationId;
    var rows = mpSchools();
    var scope = currentScope();
    if (rows.some(function (row) { return row.id === scope; })) return scope;
    return rows.length === 1 ? rows[0].id : '';
  }
  // A member defaults to their brand's tuition. A walk-in has no safe guess, so staff choose.
  function mpCategory(key, who) {
    var form = mpForm(key);
    if (form.category != null) return form.category;
    if (!who) return '';
    return uiLib.school(memberSchoolId(who)).partyBrand === 'goninja' ? 'gn_classes' : 'tuition';
  }
  /** One month follows the family's receipt choice. Tuition paid once always gets a receipt, so staff say which it is. */
  function mpTuition(category) { return ['tuition', 'gn_classes', 'gn_after_school'].indexOf(category) >= 0; }
  function mpAmountCents(raw) {
    var text = String(raw || '').replace(/[$,\s]/g, '');
    return /^(\d+(\.\d{0,2})?|\.\d{1,2})$/.test(text) ? Math.round(parseFloat(text) * 100) : 0;
  }
  function mpDate(iso) {
    var year = String(iso).slice(0, 4);
    return rules.prettyDate(iso) + (year === rules.chicagoToday().slice(0, 4) ? '' : ', ' + year);
  }
  function mpDupesHtml(key, form) {
    if (!form.dupes || !form.dupes.length) return '';
    var from = { gymdesk: 'Imported from GymDesk', gymdesk_shop: 'GymDesk pro shop sale', crm: 'Already recorded here' };
    return '<div class="mp-dupes" role="alert" tabindex="-1"><strong>This may already be in the CRM</strong>' +
      '<p>Recording it again would count the income twice.</p><ul>' + form.dupes.map(function (row) {
        return '<li><strong>' + esc(uiLib.money(row.amountCents)) + ' on ' + esc(mpDate(row.paidOn)) + '</strong>' +
          '<span>' + esc([from[row.source] || '', row.method, row.name, row.detail].filter(Boolean).join(' · ')) + '</span></li>';
      }).join('') + '</ul><div class="mp-dupe-acts">' +
      '<button type="button" class="big primary" data-act="mp-cancel" data-key="' + esc(key) + '">Don’t record it</button>' +
      '<button type="button" class="big" data-act="mp-confirm" data-key="' + esc(key) + '"' + (ui.mpBusy ? ' disabled' : '') + '>It’s a different payment, record it</button></div></div>';
  }
  /** One of two parents paid more than their share. Only staff know which months it is for. */
  function mpCoversHtml(key, form, payers) {
    if (!form.share) return '';
    var paid = payers.filter(function (row) { return row.guardianId === form.payer; })[0];
    var name = paid ? String(paid.name).split(' ')[0] : 'Each parent';
    var both = form.payer === 'both';
    // Their own share is paid already, and the other parent's is not.
    var open = form.share.otherShare;
    if (open) {
      return '<fieldset class="mp-covers" role="group" aria-label="Is this for the other parent’s share?"><legend>Is this for the other parent’s share?</legend>' +
        '<p class="meta">' + esc(name + '’s share of the ' + mpDate(open.dueOn) + ' bill is paid. The other parent still owes ' + uiLib.money(open.leftCents) + '.') + '</p>' +
        [['both', 'Yes. Put it on the other parent’s share. Their card is not charged for what it pays.'], ['own', 'No, it is only for ' + name + '’s own next months. The other parent still pays their share.']].map(function (row) {
          return '<label class="sp-choice"><input type="radio" name="mp-covers" data-act="mp-field" data-key="' + esc(key) + '" data-field="covers" value="' + row[0] + '"' + (form.covers === row[0] ? ' checked' : '') + '><span>' + esc(row[1]) + '</span></label>';
        }).join('') + '</fieldset>';
    }
    return '<fieldset class="mp-covers" role="group" aria-label="What does it pay for?"><legend>What does it pay for?</legend>' +
      '<p class="meta">' + esc(both ? 'One of the halves is more than that parent’s share of one bill.' : name + '’s share of one bill is ' + uiLib.money(form.share.shareCents) + ', and the whole bill is ' + uiLib.money(form.share.billCents) + '.') + '</p>' +
      [['both', 'The whole bill, for both parents. The other parent is not charged for it.'], ['own', both ? 'Only their own shares, this month and later.' : 'Only ' + name + '’s own share. The rest is for ' + name + '’s next months, or a brother or sister.']].map(function (row) {
        return '<label class="sp-choice"><input type="radio" name="mp-covers" data-act="mp-field" data-key="' + esc(key) + '" data-field="covers" value="' + row[0] + '"' + (form.covers === row[0] ? ' checked' : '') + '><span>' + esc(row[1]) + '</span></label>';
      }).join('') + '</fieldset>';
  }
  function manualPaymentCard(who) {
    var key = who ? who.id : MP_WALKIN;
    var form = mpForm(key);
    var check = form.method === 'check';
    var today = rules.chicagoToday();
    form.shownOn = today;
    var category = mpCategory(key, who);
    var payers = who ? form.payers || payersOf(who.id) : [];
    var attrs = ' data-act="mp-field" data-key="' + esc(key) + '" data-field="';
    var catOptions = (category ? '' : '<option value="">Choose one</option>') + ['LVLUP', 'GO NINJA'].map(function (brand) {
      // A membership fee is never tuition, and no bill is closed with it. It sits right under Tuition, the first row, so it is seen.
      return '<optgroup label="' + (brand === 'LVLUP' ? 'LVLUP' : 'Go Ninja') + '">' + TX_CATEGORIES.slice(0, 1).concat([['membership_fee', 'Membership fee (upgrade or entry fee)', 'LVLUP']], TX_CATEGORIES.slice(1)).filter(function (c) { return c[2] === brand; }).map(function (c) {
        return '<option value="' + c[0] + '"' + (category === c[0] ? ' selected' : '') + '>' + esc(c[1]) + '</option>';
      }).join('') + '</optgroup>';
    }).join('');
    var school = who ? '' : mpWalkinSchool();
    var schoolField = who ? '' : '<label>School<select' + attrs + 'locationId">' + (school ? '' : '<option value="">Choose a school</option>') +
      mpSchools().map(function (row) {
        return '<option value="' + esc(row.id) + '"' + (row.id === school ? ' selected' : '') + '>' + esc(row.name) + '</option>';
      }).join('') + '</select></label>';
    function tender(id, label) {
      var on = check === (id === 'check');
      return '<button type="button" class="chip' + (on ? ' on' : '') + '" data-act="mp-method" data-key="' + esc(key) + '" data-method="' + id + '" aria-pressed="' + on + '">' + label + '</button>';
    }
    return '<div class="card mp-card">' + (who ? '<div class="meta">Record a cash or check payment</div>' : '') +
      '<div class="mp-tender">' + tender('cash', 'Cash') + tender('check', 'Check') + '</div>' +
      '<div class="mp-fields">' + schoolField +
      '<label>Amount $<input inputmode="decimal" autocomplete="off" value="' + esc(form.amount) + '"' + attrs + 'amount"></label>' +
      '<label>Date received<input type="date" max="' + esc(today) + '" value="' + esc(form.paidOn == null ? today : form.paidOn) + '"' + attrs + 'paidOn"></label>' +
      '<label>Goes to<select' + attrs + 'category">' + catOptions + '</select></label>' +
      (who && mpTuition(category) ? '<label>This pays for<select' + attrs + 'once"><option value="">Choose one</option>' + [['month', 'One month'], ['once', 'A year, a session, or other tuition paid once']].map(function (row) {
        return '<option value="' + row[0] + '"' + (form.once === row[0] ? ' selected' : '') + '>' + row[1] + '</option>';
      }).join('') + '</select></label>' : '') +
      (check ? '<label>Check #<input autocomplete="off" value="' + esc(form.checkNo) + '"' + attrs + 'checkNo"></label>' : '') +
      (payers.length ? '<label>Who paid?<select' + attrs + 'payer"><option value="">Choose one</option>' + payers.map(function (row) { return [row.guardianId, row.name]; })
        .concat(payers.length === 2 ? [['both', 'Both, half each']] : [], [['unknown', 'I do not know']]).map(function (row) {
          return '<option value="' + esc(row[0]) + '"' + (form.payer === row[0] ? ' selected' : '') + '>' + esc(row[1]) + '</option>';
        }).join('') + '</select></label>' : '') +
      '</div>' + mpCoversHtml(key, form, payers) + (payers.length ? '<p class="meta">Two people pay for this family. For a tuition share, use Record a payment under Split payments, so it lands on the right bill.</p>' : '') +
      '<label class="mp-note">' + (who ? 'Note' : 'Who paid, and what for') + '<input maxlength="300" value="' + esc(form.note) + '"' + attrs + 'note" placeholder="Optional"></label>' +
      mpDupesHtml(key, form) +
      (form.status ? '<p class="mp-status ' + form.status.tone + '" role="status">' + esc(form.status.text) + '</p>' : '') +
      '<button type="button" class="big primary" data-act="mp-record" data-key="' + esc(key) + '"' + (ui.mpBusy ? ' disabled' : '') + '>Record payment</button>' +
      '<p class="meta">Records money you already received. It never charges a card.' +
      (ui.manualPaymentsOn ? '' : ' Recording is turned off for now, so nothing is saved.') + '</p></div>';
  }
  function walkinPaymentSheet() {
    if (!ui.mpWalkinOpen || !mayCash()) return '';
    return '<div class="sheet mp-sheet"><button type="button" class="sheet-back" data-act="mp-walkin-close" aria-label="Close"></button>' +
      '<div class="panel" role="dialog" aria-label="Record cash or a check"><h2>Record cash or a check</h2>' +
      '<p class="lede">For someone without a member profile. For a member, open their profile and record it there so it shows in their history.</p>' +
      manualPaymentCard(null) +
      '<button type="button" class="big" data-act="mp-walkin-close">Close</button></div></div>';
  }
  function mpRender() { ui.holdScroll = true; render(); }
  function mpSay(key, tone, text) {
    mpForm(key).status = { tone: tone, text: text };
    mpRender();
    var note = document.querySelector('.mp-status');
    if (note && note.scrollIntoView) note.scrollIntoView({ block: 'nearest' });
  }
  function recordManualPayment(key, confirmed) {
    if (!key || ui.mpBusy) return;
    var walkin = key === MP_WALKIN;
    var who = walkin ? null : findPerson(key);
    if (!walkin && !who) return;
    var form = mpForm(key);
    form.dupes = null;
    form.status = null;
    var amountCents = mpAmountCents(form.amount);
    var locationId = walkin ? mpWalkinSchool() : '';
    var category = mpCategory(key, who);
    var paidOn = form.paidOn == null ? form.shownOn : form.paidOn;
    var today = rules.chicagoToday();
    if (walkin && !locationId) { mpSay(key, 'bad', 'Choose the school this money belongs to.'); return; }
    if (!(amountCents > 0)) { mpSay(key, 'bad', 'Enter an amount in dollars, like 45 or 45.50.'); return; }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(paidOn)) { mpSay(key, 'bad', 'Enter the date you received the money.'); return; }
    if (paidOn > today) { mpSay(key, 'bad', 'The date received cannot be in the future.'); return; }
    if (!category) { mpSay(key, 'bad', 'Choose what the money goes to.'); return; }
    if (who && mpTuition(category) && !form.once) { mpSay(key, 'bad', 'Choose what this tuition pays for: one month, or paid once.'); return; }
    var payers = who ? form.payers || payersOf(key) : [];
    if (payers.length && !form.payer) { mpSay(key, 'bad', 'Choose who paid.'); return; }
    if (form.share && !form.covers) { mpSay(key, 'bad', form.share.otherShare ? 'Say if this is for the other parent’s share.' : 'Choose what it pays for: the whole bill, or one parent’s share.'); return; }
    if (walkin ? !(uiLib.dataMode() === 'live' && liveSignedIn()) : !payLive(key)) {
      mpSay(key, 'ok', 'Preview only. Nothing was recorded.');
      return;
    }
    var method = form.method === 'check' ? 'check' : 'cash';
    var payload = {
      method: method,
      paidOn: paidOn,
      checkNumber: method === 'check' ? form.checkNo : '',
      note: form.note,
      lineItems: [{ category: category, amountCents: amountCents, description: form.note }],
    };
    if (walkin) payload.locationId = locationId; else payload.memberId = key;
    if (who && mpTuition(category)) payload.tuitionPaidOnce = form.once === 'once';
    if (confirmed) payload.confirmDuplicate = true;
    if (payers.length) payload.payerGuardianId = form.payer;
    if (form.share) payload.splitCovers = form.covers;
    var halves = payers.length === 2 && form.payer === 'both';
    var secondCents = Math.floor(amountCents / 2);
    if (halves) {
      if (!secondCents) { mpSay(key, 'bad', 'That is too small to halve.'); return; }
      payload.payerGuardianId = payers[0].guardianId;
      payload.lineItems[0].amountCents = amountCents - secondCents;
    }
    ui.mpBusy = true;
    mpRender();
    uiLib.api('/v1/pos/manual-payment', { method: 'POST', body: payload }).then(function (res) {
      if (halves && res.ok && res.body && res.body.persisted) {
        // Two payments, one for each payer. The second one is only said to be recorded when it is.
        var second = Object.assign({}, payload, { payerGuardianId: payers[1].guardianId, lineItems: [Object.assign({}, payload.lineItems[0], { amountCents: secondCents })] });
        uiLib.api('/v1/pos/manual-payment', { method: 'POST', body: second }).then(function (other) {
          ui.mpBusy = false;
          var saved = other.ok && other.body && other.body.persisted;
          ui.mpForms[key] = Object.assign(mpForm(key), saved ? { amount: '', checkNo: '', note: '', paidOn: null, payer: '', covers: '', share: null } : { amount: (secondCents / 100).toFixed(2), payer: payers[1].guardianId });
          mpSay(key, saved ? 'ok' : 'bad', uiLib.money(amountCents - secondCents) + ' is recorded for ' + payers[0].name + '. ' + uiLib.money(secondCents) + ' for ' + payers[1].name +
            (saved ? ' is recorded too.' : other.offline ? ' may or may not be recorded. Check before you record it again.' : ' is not recorded. ' + ((other.body && other.body.error && other.body.error.message) || 'Try that one again.')));
          loadMemberDesk(who);
          pullBillingSummary();
        });
        return;
      }
      ui.mpBusy = false;
      var b = res.body;
      if (b && typeof b.enabled === 'boolean') ui.manualPaymentsOn = b.enabled;
      if (res.ok && b && b.disabled) {
        mpSay(key, 'ok', 'Nothing was recorded. Recording cash and checks is still turned off.');
      } else if (res.ok && b && b.persisted) {
        // Keep the method, school, and category for the next one. The date goes back
        // to today so a past date is always a deliberate choice.
        ui.mpForms[key] = Object.assign(mpForm(key), { amount: '', checkNo: '', note: '', once: '', paidOn: null, payer: '', covers: '', share: null });
        mpSay(key, 'ok', uiLib.money(amountCents) + ' ' + method + ' recorded for ' + mpDate(paidOn) + '.' + (b.receiptEmail === 'sent' ? ' The receipt was emailed.' : b.receiptEmail === 'part_sent' ? ' One parent did not get the receipt email. The CRM tries again tomorrow morning.' : ['no_email', 'bounced', 'not_sent', 'not_asked'].indexOf(b.receiptEmail) >= 0 ? ' No receipt was emailed. To send one, open Billing, Transactions.' : ''));
        if (who) loadMemberDesk(who); // refetch so the payment shows in history
        pullBillingSummary();
      } else if (res.status === 409 && b && b.error && b.error.code === 'choose_payer') {
        form.payers = (b.error.details && b.error.details.choices) || [];
        mpSay(key, 'bad', 'Two people pay for this family. Choose who paid. Nothing was recorded.');
      } else if (res.status === 409 && b && b.error && b.error.code === 'whole_or_share' && halves && b.error.details && b.error.details.otherShare) {
        // One of them has paid already, so a half from each would not be right for either.
        mpSay(key, 'bad', 'One parent already paid their share of the ' + mpDate(b.error.details.otherShare.dueOn) + ' bill. Record one payment for each parent. Nothing was recorded.');
      } else if (res.status === 409 && b && b.error && b.error.code === 'whole_or_share') {
        form.share = b.error.details || {};
        form.covers = '';
        mpSay(key, 'bad', form.share.otherShare ? 'The other parent’s share is not paid yet. Say if this is for that share. Nothing was recorded.' : 'This is more than one parent’s share. Choose what it pays for. Nothing was recorded.');
      } else if (res.status === 409 && b && b.error && b.error.code === 'possible_duplicate') {
        form.dupes = b.duplicates || [];
        mpRender();
        var warning = document.querySelector('.mp-dupes');
        if (warning) { warning.scrollIntoView({ block: 'nearest' }); warning.focus({ preventScroll: true }); }
      } else if (res.offline) {
        mpSay(key, 'bad', 'The connection dropped, so it may or may not have been recorded. Check before you record it again.');
      } else {
        mpSay(key, 'bad', (b && b.error && b.error.message) || 'Could not record the payment.');
      }
    });
  }
  function walletCtx() {
    var id = ui.drawer;
    return { ui: ui, api: uiLib.api, render: render, toast: toast, memberId: id, cards: ui.pmLiveData[id] || [], reload: function () { ui.pmLoaded[id] = false; } };
  }
  // Sample view only. Live plans are in plan-desk.js.
  function savePaymentPlan() {
    if (Math.round((parseFloat(ui.planTotal) || 0) * 100) <= 0) { toast('bad', 'Enter a total first.'); return; }
    toast('ok', 'This preview just shows the split. Nothing was saved.');
  }

  // ---------------------------------------------------------------------------
  // Bulk "collect cards" campaign — a cutover tool on the Financials page. Issues a
  // card-update link for every member in a school at once, and shows how many have
  // re-entered their card. Backend: POST /v1/card-update-links/bulk +
  // GET /v1/card-update-links/campaign. Same gate as a single link. Nothing charges.
  // ---------------------------------------------------------------------------
  function cardCampaignLive() { return uiLib.dataMode() === 'live' && uiLib.token(); }
  function loadCardCampaign() {
    if (!cardCampaignLive() || ui.cardCampaignLoaded) return;
    ui.cardCampaignLoaded = true;
    uiLib.api('/v1/card-update-links/campaign?school=' + encodeURIComponent(ui.cardCampaignSchool)).then(function (res) {
      if (res.ok && res.body) { ui.cardCampaign = res.body; render(); }
    });
  }
  // The links are made but nobody is told about them yet, so the live desk does not offer this.
  function cardCampaignPanel() {
    if (!isAdminStaff() || liveDesk()) return '';
    if (cardCampaignLive()) loadCardCampaign();
    var schools = [['waunakee', 'Waunakee'], ['eastmad', 'East Madison'], ['verona', 'Verona'], ['deforest', 'DeForest'], ['goninjaW', 'Go Ninja Waunakee'], ['goninjaV', 'Go Ninja Verona']];
    var sel = '<select id="cc-school" data-act="cc-school">' + schools.map(function (s) {
      return '<option value="' + s[0] + '"' + (ui.cardCampaignSchool === s[0] ? ' selected' : '') + '>' + esc(s[1]) + '</option>';
    }).join('') + '</select>';
    var c = ui.cardCampaign;
    var status = (cardCampaignLive() && c)
      ? '<div class="tiles"><div class="card"><div class="meta">Card re-entered</div><div class="price">' + (c.used || 0) + '</div></div>' +
        '<div class="card"><div class="meta">Link pending</div><div class="price">' + (c.pending || 0) + '</div></div>' +
        '<div class="card"><div class="meta">Expired</div><div class="price">' + (c.expired || 0) + '</div></div></div>'
      : '<p class="quiet">' + (cardCampaignLive() ? 'Loading campaign status…' : 'Connect live data to run a real campaign.') + '</p>';
    return '<h2>Collect cards (cutover)</h2>' +
      '<div class="card"><p class="meta">Make a secure link for every member at a school to add their card on file. They enter it at the processor — no card data passes through here.</p>' +
      '<div class="split"><label>School' + sel + '</label>' +
      '<button type="button" class="big primary" data-act="cc-issue"' + (ui.cardCampaignBusy ? ' disabled' : '') + '>' + (ui.cardCampaignBusy ? 'Issuing…' : 'Issue links to all members') + '</button></div>' +
      status +
      '<p class="meta">' + (ui.cardUpdateLinksOn ? 'Card-update links are on.' : 'Card-update links are off. While off, nothing is issued or sent.') + '</p></div>';
  }
  function issueCardCampaign() {
    if (ui.cardCampaignBusy) return;
    if (!cardCampaignLive()) { toast('ok', 'The collect-cards campaign is live-data only.'); return; }
    ui.cardCampaignBusy = true; render();
    uiLib.api('/v1/card-update-links/bulk', { method: 'POST', body: { school: ui.cardCampaignSchool } }).then(function (res) {
      ui.cardCampaignBusy = false;
      if (res.ok && res.body && res.body.disabled) toast('ok', 'Card-update links are off. Nothing was issued.');
      else if (res.ok && res.body && res.body.issued != null) { ui.cardCampaignLoaded = false; toast('ok', 'Issued ' + res.body.issued + ' card-update link(s).'); }
      else toast('bad', (res.body && res.body.error && res.body.error.message) || 'Could not issue links.');
      render();
    });
  }

  function incidentsPanel(who) {
    if (!who || who.role === 'parent') return '';
    var rows = memberIncidents(who.id);
    var openCount = rows.filter(function (r) { return r.followUpStatus !== 'resolved'; }).length;
    var list = rows.length
      ? rows.map(incidentCard).join('')
      : (ui.incidentsError && ui.incidentsError[who.id]) ? '<div class="note" role="alert"><p>Incidents did not load.</p><button type="button" class="big" data-act="retry-incidents" data-id="' + esc(who.id) + '">Try again</button></div>'
      : incidentLive(who.id) && !ui.incidentsLive[who.id] ? '<p class="quiet">Loading incidents…</p>'
      : '<p class="quiet">No incidents logged for ' + esc(who.first) + '.</p>';
    return '<h2>Incidents' + (openCount ? ' <span class="badge warn">' + openCount + ' open</span>' : '') + '</h2>' +
      '<div class="inc-list">' + list + '</div>' +
      incidentForm(who);
  }

  function saveIncident() {
    var who = findPerson(ui.drawer);
    if (!who || !who.id) return;
    var desc = (document.getElementById('inc-desc') || {}).value || '';
    if (!desc.trim()) { toast('bad', 'Describe what happened first.'); return; }
    var type = (document.getElementById('inc-type') || {}).value || incidentPicks(who.id).type;
    var severity = (document.getElementById('inc-severity') || {}).value || incidentPicks(who.id).severity;
    var occurred = (document.getElementById('inc-occurred') || {}).value || store.today;
    var action = (document.getElementById('inc-action') || {}).value || '';
    var guardian = !!(document.getElementById('inc-guardian') || {}).checked;
    // Live member: POST the real incident. While INCIDENTS_ENABLED is off the
    // backend returns { disabled } and writes nothing — reported honestly.
    if (incidentLive(who.id)) {
      if (ui.incidentBusy) return;
      ui.incidentBusy = true;
      uiLib.api('/v1/incidents', {
        method: 'POST',
        body: {
          memberId: who.id, type: type, severity: severity,
          occurredAt: new Date(occurred + 'T12:00:00').toISOString(),
          description: desc.trim(), actionTaken: action.trim(), guardianNotified: guardian,
        },
      }).then(function (res) {
        ui.incidentBusy = false;
        if (res.offline) { toast('bad', 'The CRM did not answer. Nothing was saved.'); return; }
        if (res.ok && res.body && res.body.saved && res.body.incident) {
          var inc = res.body.incident;
          ui.incidentsLive[who.id] = [{
            id: inc.id, type: inc.type, severity: inc.severity, occurredAt: inc.occurredAt,
            description: inc.description, actionTaken: inc.actionTaken, followUpStatus: inc.followUpStatus,
            guardianNotified: inc.guardianNotified, createdBy: inc.createdBy, followups: [], live: true,
          }].concat(ui.incidentsLive[who.id] || []);
          incidentDone(who.id);
          toast('ok', 'Incident saved. The parent was not messaged.');
          render();
          return;
        }
        if (res.ok && res.body && res.body.disabled) {
          toast('bad', 'Incident reports are turned off, so nothing was saved. Write it down and tell a school lead.');
          return;
        }
        var msg = res.body && res.body.error && res.body.error.message ? res.body.error.message : 'That incident could not be saved.';
        toast('bad', msg);
        render();
      });
      return;
    }
    var record = {
      id: 'inc-' + Date.now(),
      type: type, severity: severity,
      occurredAt: new Date(occurred + 'T12:00:00').toISOString(),
      description: desc.trim(), actionTaken: action.trim(),
      followUpStatus: 'open', guardianNotified: guardian,
      createdBy: ui.actorEmail || 'you@desk', followups: [],
    };
    store.incidents = store.incidents || {};
    store.incidents[who.id] = [record].concat(store.incidents[who.id] || []);
    incidentDone(who.id);
    save();
    toast('ok', 'Incident recorded in this preview. INCIDENTS_ENABLED is off, so nothing was sent and no guardian was notified.');
  }

  // PATCH /v1/incidents/:id for a live member; falls back to the local preview
  // record otherwise. `patch` is { followUpStatus? , note? }.
  function patchIncidentLive(who, id, patch, okMsg) {
    uiLib.api('/v1/incidents/' + encodeURIComponent(id), { method: 'PATCH', body: patch }).then(function (res) {
      if (res.offline) { toast('bad', 'The CRM did not answer. Nothing was saved.'); return; }
      if (res.ok && res.body && res.body.disabled) {
        toast('bad', 'Incident reports are turned off, so nothing was saved. Ask an administrator.');
        return;
      }
      if (!res.ok) {
        var msg = res.body && res.body.error && res.body.error.message ? res.body.error.message : 'That update could not be saved.';
        toast('bad', msg);
        return;
      }
      // Apply the confirmed change to the loaded live list.
      var list = ui.incidentsLive[who.id] || [];
      var row = list.filter(function (r) { return r.id === id; })[0];
      if (row && res.body.incident) {
        row.followUpStatus = res.body.incident.followUpStatus;
        row.guardianNotified = res.body.incident.guardianNotified;
      }
      if (patch.note) noteDone('inc-note ' + id, patch.note);
      if (row && patch.note) row.followups = (row.followups || []).concat([{ note: patch.note, createdAt: new Date().toISOString() }]);
      toast('ok', okMsg);
      render();
    });
  }

  function setIncidentStatus(id, status) {
    var who = findPerson(ui.drawer);
    var next = status === 'resolved' ? 'resolved' : 'open';
    if (incidentLive(who.id)) { patchIncidentLive(who, id, { followUpStatus: next }, 'Follow-up status updated.'); return; }
    var list = (store.incidents && store.incidents[who.id]) || [];
    var row = list.filter(function (r) { return r.id === id; })[0];
    if (!row) return;
    row.followUpStatus = next;
    save();
    render();
  }

  function saveIncidentNote(id) {
    var who = findPerson(ui.drawer);
    var box = document.getElementById('inc-note-' + id);
    var note = box ? (box.value || '').trim() : '';
    if (!note) { toast('bad', 'Write a follow-up note first.'); return; }
    if (incidentLive(who.id)) { patchIncidentLive(who, id, { note: note }, 'Follow-up saved. Nothing was sent.'); return; }
    var list = (store.incidents && store.incidents[who.id]) || [];
    var row = list.filter(function (r) { return r.id === id; })[0];
    if (!row) return;
    noteDone('inc-note ' + id);
    row.followups = (row.followups || []).concat([{ note: note, createdAt: new Date().toISOString() }]);
    save();
    toast('ok', 'Follow-up saved in this preview. Nothing was sent.');
  }

  function noteStamp(row) {
    if (!row) return '';
    if (row.source === 'gymdesk_import') return row.originalNotedOn || '';
    var raw = row.createdAt || '';
    var when = raw && String(raw).length > 10 ? new Date(raw) : null;
    if (!when || isNaN(when)) return raw ? String(raw).slice(0, 10) : '';
    return when.toLocaleString('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  }

  function noteAuthor(row) {
    if (row.authorName) return row.authorName;
    if (row.authorLabel) return row.authorLabel;
    return row.source === 'gymdesk_import' ? 'GymDesk import' : 'Staff';
  }

  function orderedNotes(list) {
    return (list || []).slice().sort(function (a, b) {
      var ap = a.pinned ? 1 : 0;
      var bp = b.pinned ? 1 : 0;
      if (ap !== bp) return bp - ap;
      return String(b.createdAt || b.pinnedAt || '').localeCompare(String(a.createdAt || a.pinnedAt || ''));
    });
  }

  var NOTE_PLACEHOLDERS = {
    'No note yet.': true,
    'No pinned note.': true,
    'No pinned note yet.': true,
  };

  function notesFor(who) {
    if (!ui.profileNotes) ui.profileNotes = {};
    if (Object.prototype.hasOwnProperty.call(ui.profileNotes, who.id)) return ui.profileNotes[who.id];
    if (who.live) return null;
    var text = who.note || '';
    if (!text || NOTE_PLACEHOLDERS[text]) {
      ui.profileNotes[who.id] = [];
      return ui.profileNotes[who.id];
    }
    ui.profileNotes[who.id] = [{
      id: 'preview-' + who.id,
      body: text,
      pinned: true,
      source: 'staff',
      authorLabel: 'Staff',
      authorName: '',
      originalNotedOn: null,
      createdAt: '',
    }];
    return ui.profileNotes[who.id];
  }

  function syncNoteBanner(who) {
    var list = notesFor(who) || [];
    var pinned = orderedNotes(list).filter(function (row) { return row.pinned; })[0];
    who.note = pinned ? pinned.body : 'No pinned note.';
  }

  function applyMemberNotes(who, notes) {
    if (!ui.profileNotes) ui.profileNotes = {};
    ui.profileNotes[who.id] = notes || [];
    syncNoteBanner(who);
    if (ui.drawer === who.id) render();
  }

  function loadMemberNotes(who) {
    if (!who || !who.live || !uiLib.token()) return;
    uiLib.api('/v1/members/' + encodeURIComponent(who.id) + '/notes').then(function (res) {
      if (ui.drawer !== who.id) return;
      ui.notesError = res.ok && res.body ? '' : 'Notes did not load.';
      if (ui.notesError) { ui.holdScroll = true; render(); return; }
      applyMemberNotes(who, res.body.notes || []);
    });
  }

  function pinnedNoteCount(list, exceptId) {
    return (list || []).filter(function (row) { return row.pinned && row.id !== exceptId; }).length;
  }

  /** What is typed in a note box, until the server has it. The page is drawn again while somebody writes. */
  function noteTyped(id) { return (ui.noteDrafts || {})[id]; }
  function noteDone(id, text) { if (ui.noteDrafts && (text == null || (ui.noteDrafts[id] || '').trim() === text)) delete ui.noteDrafts[id]; }
  function noteInput(box) {
    var on = box && box.getAttribute ? box.getAttribute('data-note-for') : '';
    if (!on) return false;
    ui.noteDrafts = ui.noteDrafts || {};
    ui.noteDrafts[on] = box.value;
    return true;
  }
  /** Which text a box holds: a note, an incident, a search box that keeps its own words (data-caret), or a line of the form for a student's or parent's details. */
  function boxKey(box) { return box && box.id && box.getAttribute ? box.getAttribute('data-note-for') || box.getAttribute('data-caret') || (box.getAttribute('data-me') ? 'me ' + ui.drawer : '') : ''; }
  /** Without `at`: where the cursor is, when it is in such a box. With it: puts the cursor back, if that box is still on the page. */
  function noteCursor(at) {
    if (!at) {
      var box = document.activeElement;
      return boxKey(box) ? { id: box.id, on: boxKey(box), from: box.selectionStart, to: box.selectionEnd, top: box.scrollTop } : null;
    }
    var again = document.getElementById(at.id);
    if (!again || boxKey(again) !== at.on) return null;
    again.focus({ preventScroll: true });
    try { again.setSelectionRange(at.from, at.to); again.scrollTop = at.top; } catch (err) { /* older browsers */ }
    return null;
  }

  function notesSection(who) {
    var list = notesFor(who);
    var rows = orderedNotes(list || []);
    var cards = rows.map(function (row) {
      var editing = ui.noteEditId === row.id;
      var badge = row.source === 'gymdesk_import' ? '<span class="badge">Imported from GymDesk</span> ' : '';
      var when = noteStamp(row);
      var meta = noteAuthor(row) + (when ? ' · ' + when : '');
      var body = editing
        ? '<label>Edit note<textarea id="note-edit-body" rows="4" data-note-for="' + esc(row.id) + '">' + esc(noteTyped(row.id) == null ? row.body : noteTyped(row.id)) + '</textarea></label>' +
          '<div class="note-actions"><button type="button" class="big primary" data-act="note-save" data-id="' + esc(row.id) + '"' + (ui.noteBusy && ui.noteBusy[row.id] ? ' disabled' : '') + '>Save note</button>' +
          '<button type="button" class="big" data-act="note-edit-cancel">Cancel</button></div>'
        : '<p class="note-body">' + esc(row.body) + '</p>' +
          '<div class="note-actions">' +
          '<button type="button" class="textbtn" data-act="note-edit" data-id="' + esc(row.id) + '">Edit</button>' +
          '<button type="button" class="textbtn" data-act="note-pin" data-id="' + esc(row.id) + '">' + (row.pinned ? 'Unpin' : 'Pin') + '</button>' +
          '<button type="button" class="textbtn" data-act="note-delete" data-id="' + esc(row.id) + '">Delete</button></div>';
      return '<div class="card member-note" data-note="' + esc(row.id) + '">' + badge + '<div class="meta">' + esc(meta) + '</div>' + body + '</div>';
    }).join('');
    var empty = rows.length ? '' : ui.notesError ? tryAgainHtml(ui.notesError, 'retry-profile') : '<p class="quiet">' + (who.live && !list ? 'Loading notes.' : 'No notes yet.') + '</p>';
    return '<h2 id="part-notes">Notes</h2><div class="member-notes" data-member="' + esc(who.id) + '">' + cards + empty +
      '<label>Add a note<textarea id="note-add-body" rows="3" data-note-for="' + esc(who.id) + '" placeholder="Write a note for this profile">' + esc(noteTyped(who.id) || '') + '</textarea></label>' +
      '<button type="button" class="big primary" data-act="note-add"' + (ui.noteBusy && ui.noteBusy[who.id] ? ' disabled' : '') + '>Add note</button></div>';
  }

  function loadMemberDesk(who) {
    if (!who || !who.live || !liveSignedIn()) return;
    ui.memberDesk = ui.memberDesk || {};
    uiLib.api('/v1/desk/members/' + encodeURIComponent(who.id)).then(function (res) {
      if (ui.drawer !== who.id) return;
      // A link to someone this login may not see. The server decides, and nothing about them is shown.
      if ((res.status === 403 || res.status === 404) && !(ui.liveMembers || []).some(function (row) { return row.id === who.id; })) {
        ui.drawerRefused = who.id;
        ui.holdScroll = true;
        render();
        return;
      }
      ui.drawerRefused = '';
      ui.memberDeskError = res.ok && res.body ? '' : 'This student’s details did not load.' + (res.offline ? ' The CRM did not answer.' : '');
      if (ui.memberDeskError) { ui.holdScroll = true; render(); return; }
      ui.memberDesk[who.id] = res.body;
      if (res.body.locationId) {
        var known = (ui.liveMembers || []).filter(function (row) { return row.id === who.id; })[0] || (ui.knownPeople || {})[who.id];
        if (known) known.school = res.body.locationId;
        var named = ((res.body.family && res.body.family.members) || []).filter(function (row) { return row.id === who.id; })[0];
        if (known && named) { known.first = named.firstName; known.last = named.lastName; }
      }
      if (res.body.upcoming && res.body.upcoming.amountCents) who.planCents = res.body.upcoming.amountCents;
      if (window.CrmUpcomingPayment) window.CrmUpcomingPayment.load(moneyCtx(), who.id);
      if (window.CrmSplitPay && can('billing') && res.body.canSeeMoney !== false) window.CrmSplitPay.load(moneyCtx(), who.id);
      if (window.CrmFamilyHolds && !ui.actorCoach && res.body.canSeeFamilyHolds !== false) window.CrmFamilyHolds.load(moneyCtx(), who.id);
      if (window.CrmMemberTop) window.CrmMemberTop.load(memberTopCtx(), res.body, who);
      ui.holdScroll = true;
      render();
    });
  }

  function attendanceWord(row) {
    if (row.source !== 'booking') return 'checked in';
    if (row.status === 'no_show' || row.status === 'released') return 'did not come';
    if (row.status === 'cancelled' || row.status === 'late_cancel') return 'canceled';
    if (row.status === 'waitlist') return 'on the waitlist';
    return row.notCheckedIn ? 'not checked in' : 'booked';
  }

  /** One line for each class on a day. Being checked in says more than having booked it. */
  function visitsOf(rows) {
    function weight(row) { return row.source !== 'booking' ? 2 : !row.status || row.status === 'booked' ? 1 : 0; }
    var kept = [];
    (rows || []).forEach(function (row) {
      var at = kept.map(function (have) { return have.date === row.date && have.className === row.className && have.locationId === row.locationId; }).indexOf(true);
      if (at < 0) kept.push(row);
      else if (weight(row) > weight(kept[at])) kept[at] = row;
    });
    return kept;
  }

  function attendanceHtml(who) {
    var desk = (ui.memberDesk && ui.memberDesk[who.id]) || null;
    var rows = desk ? visitsOf(desk.attendance).slice(0, 12).map(function (row) {
      return '<div><strong>' + esc(row.className || 'Class') + '</strong><span class="meta">' + esc((row.date ? rules.prettyDate(row.date) : '') + ' · ' + attendanceWord(row)) + '</span></div>';
    }).join('') : '';
    return '<h2 id="part-attendance">Attendance</h2>' + (!desk ? '<p class="quiet">Loading attendance.</p>' : rows ? '<div class="card visit-list">' + rows + '</div>' : '<p class="quiet">No attendance on file yet.</p>');
  }

  function paymentHistoryHtml(who) {
    var desk = (ui.memberDesk && ui.memberDesk[who.id]) || null;
    if (!desk) return '<h2>Payment history</h2><p class="quiet">Loading payments.</p>';
    return desk.canSeeMoney === false ? '' : '<h2>Payment history</h2>' + window.CrmTransactions.memberHtml(moneyCtx(), desk.payments);
  }

  function memberHistoryHtml(who) {
    return !who || !who.live ? '' : attendanceHtml(who) + paymentHistoryHtml(who);
  }

  function memberTopCtx() {
    return {
      ui: ui, esc: esc, api: uiLib.api, render: render, money: uiLib.money, when: histWhen, school: uiLib.school, can: can,
      maySee: maySeeSchool, checkIn: checkInCtx(), face: faceHtml, beltFrame: beltFrame, degreeBars: degreeBarsHtml, openMember: openMember,
      openChat: center() ? function (el) { openMessagesHub('family'); center().handle('mc-open', el, centerCtx()); } : null,
    };
  }
  function memberTopWho(who, desk) {
    var row = ((desk && desk.family && desk.family.members) || []).filter(function (kid) { return kid.id === who.id; })[0];
    return Object.assign({}, who, { name: row ? (row.firstName + ' ' + row.lastName).trim() : memberNameParts(who).name, status: (row && row.status) || who.status, belt: (desk && desk.profile && desk.profile.rank) || who.belt, rankName: (desk && desk.profile && desk.profile.rank) || who.rankName, beltRank: who.beltRank, rankKey: who.rankKey });
  }

  /** Hold, cancel, and coming back, as small links under the membership. The form asks first, and nothing is saved until its own button.
   * Go Ninja has no holds and no cancelling. The rules are the pipeline's: see pipeActions. */
  function membershipLinks(who, desk, status) {
    if (!desk || !desk.profile || ui.actorCoach || String(who.school || '').indexOf('goninja') === 0) return '';
    var step = ui.pipeStep && ui.pipeStep.id === who.id && ui.pipeStep.tx !== 'keep' ? window.CrmPipeStep.html(esc, ui, who.id, store.today) : '';
    if (step) return '<div id="part-step">' + step + '</div>';
    var ends = (ui.cancelByMembership && ui.cancelByMembership[who.id]) || null;
    var familyHold = status === 'active' && desk.profile.status === 'hold';
    var links = status === 'cancelled' || status === 'inactive' ? [['reactivate', 'Bring this student back']]
      : status === 'active' || status === 'hold' ? [familyHold ? null : status === 'hold' ? ['resume', 'Resume'] : ['hold', 'Place on hold'], status === 'hold' && !ends ? null : ['cancel', ends ? 'Change last day' : 'Cancel membership']] : [];
    links = links.filter(Boolean);
    return links.length ? '<p class="mt-small">' + links.map(function (row) {
      return '<button type="button" class="textbtn" data-act="pipe-transition" data-tx="' + row[0] + '" data-id="' + esc(who.id) + '">' + row[1] + '</button>';
    }).join('') + '</p>' : '';
  }

  // Real counts from the server. 12 classes is the minimum to sign up for testing (src/eligibility.ts).
  function sinceLastBelt(profile) {
    if (!profile) return '';
    if (profile.classesSinceRank == null) return '<p class="quiet">Classes since the last belt: not available. There is no promotion date on file.</p>';
    var left = Math.max(0, 12 - profile.classesSinceRank);
    return '<p><strong>' + esc(profile.classesSinceRank) + '</strong> classes since the last promotion on ' + esc(rules.prettyDate(profile.lastPromotedOn)) + '. ' +
      (left ? esc(left) + ' more before signing up for testing.' : 'Enough classes to sign up for testing.') + '</p>';
  }

  function drawerInner() {
    if (!ui.drawer) return '';
    var who = findPerson(ui.drawer);
    if (ui.drawerRefused === ui.drawer) return '<div class="sheet-pin"><span></span><button type="button" class="sheet-close" data-act="close">' + uiLib.icon('x') + ' Close</button></div><p class="empty-state" role="alert">This student could not be opened with your login.</p>';
    if (liveDesk()) return liveDrawerInner(who);
    if (!who.note && !notesFor(who)) who.note = who.live ? 'No pinned note yet.' : 'No note yet.';
    who.stripes = who.stripes || 0;
    who.stripesNeed = who.stripesNeed || 1;
    var contacts = store.contacts.filter(function (row) { return row.personId === who.id; });
    var desk = (ui.memberDesk && ui.memberDesk[who.id]) || null;
    var cents = store.paymentPreview[who.id] != null ? store.paymentPreview[who.id] : (who.planCents || 0);
    var pay = ui.editPay
      ? '<label>Draft amount, dollars<input id="pay-amt" inputmode="decimal" value="' + esc((cents / 100).toFixed(2)) + '"></label><button type="button" class="big primary" data-act="pay-save">Save preview</button>'
      : '<div class="split"><div><div class="meta">Upcoming draft</div><strong>' + esc(uiLib.money(cents)) + '</strong></div>' + (who.live ? '' : '<button type="button" class="ghost" data-act="pay-edit">Edit</button>') + '</div>' +
        (store.paymentPreview[who.id] != null ? '<button type="button" class="textbtn" data-act="pay-undo">Undo</button>' : '');
    var next = nextClassFor(who);
    var banner = (function () {
      var list = notesFor(who);
      if (list) {
        var pinned = orderedNotes(list).filter(function (row) { return row.pinned; })[0];
        return pinned ? pinned.body : 'No pinned note.';
      }
      return who.note;
    })();
    return '<div class="sheet-pin"><div class="pin-note">Pinned note · ' + esc(banner) + '</div>' +
      '<button type="button" class="sheet-close" data-act="close">' + uiLib.icon('x') + ' Close</button></div>' +
      '<div class="who-head">' + avatarHtml(who) + '<div><h1>' + esc(who.first + ' ' + who.last) + '</h1>' + registrationBadgeHtml(who) + '<p class="lede">' + esc((who.programLabel || who.program) + ' · ' + uiLib.school(who.school).name) + '</p>' + (who.role === 'parent' ? '' : viewAsButton(who, true)) + '</div></div>' +
      memberComposeActions(who) +
      (window.CrmMemberInfo ? window.CrmMemberInfo.html(esc, who, desk, ui) : '') +
      notesSection(who) +
      (window.CrmSampleRoster && window.CrmSampleRoster.profileFamilyHtml ? window.CrmSampleRoster.profileFamilyHtml(who, ui) : '') +
      (window.CrmProfile ? window.CrmProfile.drawerActions(who) : '') +
      journeyHtml(who) +
      (desk && desk.profile ? '' : '<h2>Emergency and pickup</h2>' + (contacts.length ? contacts.map(function (row) {
        return '<div class="card"><strong>' + esc(row.name) + '</strong><div class="meta">' + esc(row.kind + ' · ' + row.relationship) + '</div></div>';
      }).join('') : '<p class="quiet">None saved.</p>')) +
      '<h2>Rank</h2>' + (window.CrmRankEvents && who.rankEventView ? window.CrmRankEvents.resultHtml(who.rankEventView, esc) : '') +
      blackBeltPanel(who) +
      '<p>' + esc(who.belt) + (who.legacyLevel ? ' · ' + esc(who.legacyLevel) : '') + (who.collarLevel ? ' · ' + esc(who.collarLevel) : '') + '</p>' +
      (who.live ? sinceLastBelt(desk && desk.profile) : window.CrmScheduler ? window.CrmScheduler.progressHtml(who, store.today, esc) : '') +
      '<h2>Tags</h2><span class="badge">' + esc(who.tag) + '</span> <span class="badge">' + esc(who.soldBy) + '</span>' +
      (window.CrmWaivers ? window.CrmWaivers.profileCard(who, null, 'staff') : '') +
      (who.live ? window.CrmUpcomingPayment.html(moneyCtx(), who, desk) : '<h2>Upcoming payment</h2><div class="card">' + pay + '<p class="meta">Preview only. Nothing was charged.</p></div>') +
      memberHistoryHtml(who) +
      cardUpdateLinkPanel(who) +
      paymentToolsPanel(who) +
      memberLifecyclePanel(who) +
      scheduledCancelPanel(who) +
      incidentsPanel(who) +
      (next ? bookNextHtml(who, next) : '<p class="quiet">No open class this week for this program.</p>');
  }

  /** The live profile shows only what the server sent about this student. */
  function liveDrawerInner(who) {
    var ninja = sideNow() === 'goninja'; // no belts, classes, holds or canceling on that side. After School and camps have their own Check in
    var desk = (ui.memberDesk && ui.memberDesk[who.id]) || null;
    var shown = memberTopWho(who, desk);
    var status = shown.status;
    var pinned = orderedNotes(notesFor(who) || []).filter(function (note) { return note.pinned; })[0];
    // "Member" is what the list says when there is no belt.
    var rank = [who.belt === 'Member' ? '' : who.belt, who.legacyLevel, who.collarLevel].filter(Boolean).join(' · ');
    var down = ui.memberDeskError && !desk;
    var top = window.CrmMemberTop && who.role !== 'parent' && !ninja ? window.CrmMemberTop : null;
    var oldHead = '<div class="who-head">' + avatarHtml(shown) + '<div><h1>' + esc(shown.name) + '</h1><p class="lede">' + esc([who.programLabel || who.program, uiLib.school(who.school).name].filter(Boolean).join(' · ') + statusBit(desk && desk.profile && desk.profile.status === 'hold' ? 'hold' : status)) + '</p></div></div>' +
      '<div class="profile-bar">' + (who.school && !ninja ? window.CrmCheckIn.buttonHtml(esc, { id: who.id, name: shown.name, school: who.school }, { cls: 'big primary' }) : '') + '</div>';
    return '<div class="sheet-pin">' + (pinned ? '<div class="pin-note">Pinned note · ' + esc(pinned.body) + '</div>' : '<span></span>') +
      '<button type="button" class="sheet-close" data-act="close">' + uiLib.icon('x') + ' Close</button></div>' +
      (top ? top.html(memberTopCtx(), shown, desk) : oldHead) +
      (ui.memberDeskError ? tryAgainHtml(ui.memberDeskError, 'retry-profile') : '') +
      '<div class="profile-bar">' +
      (can('messaging') ? '<button type="button" class="big" data-act="compose-member" data-id="' + esc(who.id) + '" data-channel="text">Text</button>' +
      '<button type="button" class="big" data-act="compose-member" data-id="' + esc(who.id) + '" data-channel="email">Email</button>' : '') +
      (who.school && can('pos', who.school) ? '<button type="button" class="big" data-act="profile-charge" data-id="' + esc(who.id) + '">Take payment</button>' : '') +
      (who.role === 'parent' ? '' : viewAsButton(who, true)) + '</div>' +
      (who.school && !ninja ? window.CrmClassBook.html(classBookCtx(), who, desk && desk.profile ? desk.profile.age : null) : '') +
      (down ? '' : attendanceHtml(who)) +
      (ninja && who.role !== 'parent' && window.CrmGnBooking ? window.CrmGnBooking.studentHtml(gnCtx(), who.id) : '') +
      (ninja ? '' : '<h2 id="part-belt">Belt</h2>' + blackBeltPanel(who) + (rank ? '<p>' + esc(rank) + '</p>' : '<p class="quiet">No belt on file.</p>') +
      sinceLastBelt(desk && desk.profile)) +
      '<div id="part-payments">' + (down ? '' : window.CrmUpcomingPayment.html(moneyCtx(), who, desk) + (window.CrmSplitPay && desk ? window.CrmSplitPay.html(moneyCtx(), who.id) : '') + paymentHistoryHtml(who)) +
      cardUpdateLinkPanel(who) +
      paymentToolsPanel(who) + '</div>' +
      (down ? '' : window.CrmMemberInfo.html(esc, who, desk, ui)) +
      window.CrmMemberEdit.memberHtml(esc, ui, desk) +
      (top ? top.messagesHtml(memberTopCtx(), shown, desk) : '') +
      notesSection(who) +
      window.CrmWaiversLive.profileCard(staffWaiverCtx(), who.id) +
      incidentsPanel(who) +
      '<h2>Membership</h2><div class="card">' + (down ? '<strong>' + esc(who.plan) + '</strong>' : window.CrmPlanChange.html(planChangeCtx(), who, desk)) + '</div>' +
      (window.CrmFamilyHolds && !ui.actorCoach && !ninja ? window.CrmFamilyHolds.profileHtml(moneyCtx(), who.id) : '') +
      (ninja ? '' : scheduledCancelPanel(who) + membershipLinks(who, desk, status)) +
      (ninja || down || !window.CrmReferrals ? '' : window.CrmReferrals.profileHtml(who));
  }

  function drawer() {
    if (!ui.drawer) return '';
    if (isIpadLandscape() && ui.tab === 'people') return '';
    var who = findPerson(ui.drawer);
    return '<div class="drawer" role="dialog" aria-modal="true" aria-label="' + esc(who.first + ' ' + who.last) + '"><div class="panel">' +
      drawerInner() +
      '</div></div>';
  }

  function nextClassFor(who) {
    var monday = rules.mondayOf(store.today);
    var rows = rules.classesForWeek(monday).concat(store.duplicated || []).filter(function (cls) {
      return rules.classFits(who, cls) && cls.date >= store.today && rules.seatsLeft(cls, store.bookings) > 0;
    });
    rows.sort(function (a, b) { return (a.date + a.time).localeCompare(b.date + b.time); });
    return rows[0] || null;
  }

  // The dashboard-form extras rules.decorateEvent does not know about. Carry them
  // from the stored raw onto the decorated row so edit/card/calendar keep them.
  function withEventExtras(decorated, raw) {
    if (!raw) return decorated;
    ['endTime', 'photoUrl', 'featured', 'hiddenFromStudents', 'blocksLessons', 'spotsDisplay', 'locationAll', 'tiers', 'rankAdvancement', 'tournament', 'attendanceMap', 'rankEventPreview', 'allSchools', 'tournamentOn', 'tournamentOpen', 'tournamentVisitors', 'tournamentAta'].forEach(function (key) {
      if (raw[key] != null) decorated[key] = raw[key];
    });
    // The practice defaults (16 spots, free belt tests, always published) must not stand in for the saved event.
    // Its link is the server's too. A link made up here would not open.
    if (liveEventsOn() && raw.brand) decorated.brand = raw.brand === 'goninja' ? 'goninja' : 'lvlup';
    if (liveEventsOn()) ['published', 'capacity', 'memberPriceCents', 'nonMemberPriceCents', 'slug', 'publicUrl', 'bookOnGoNinja', 'membersOnly', 'pays', 'noPrice'].forEach(function (key) { decorated[key] = raw[key]; });
    return decorated;
  }

  function liveEventsOn() { return uiLib.dataMode() === 'live' && liveSignedIn(); }
  function eventLiveCtx() {
    return {
      api: uiLib.api, toast: toast, render: render, reload: pullLiveEvents, esc: esc, today: store.today, day: rules.prettyDate,
      event: function (id) { return catalogEvents().filter(function (item) { return item.id === id; })[0]; },
      closeEditor: function () { ui.eventTyped = false; ui.eventEditor = ''; ui.eventFocus = ''; ui.eventName = ''; ui.portalTouched = false; render(); },
    };
  }

  /** Tournaments (tournament-desk.js), on the live desk only. */
  function tournamentDesk() { return liveEventsOn() ? window.CrmTournamentDesk || null : null; }
  function tournamentCtx(row) {
    var ctx = eventLiveCtx();
    ctx.school = uiLib.school;
    ctx.schools = previewSchools().filter(function (one) { return String(one.id).indexOf('goninja') !== 0; });
    ctx.reloadRoster = function (id) { loadLiveEventRoster(id); };
    ctx.unpick = function () { ui.rosterFind = null; };
    if (!row) return ctx;
    ctx.mayEdit = canPublish();
    ctx.payOnline = row.locationId && !row.allSchools ? (ui.payOnlineSchools || []).indexOf(row.locationId) >= 0 : (ui.payOnlineSchools || []).length > 0;
    var list = rosterAttendeesFor(row);
    ctx.mark = rosterLoadState(row.id).status === 'ready' ? list.map(function (one) { return one.rid + one.status + (one.unpaid ? 'u' : '') + (one.payment ? one.payment.refundedCents : ''); }).join() + '.' : null;
    ctx.findHtml = function () { return rosterFindHtml(row, list); };
    ctx.picked = function () { return rosterFind(row.id).pick; };
    return ctx;
  }

  function catalogEvents() {
    var source = liveDesk() || liveEventsOn()
      ? (ui.liveEvents || [])
      : ((ui.liveEvents && ui.liveEvents.length) ? ui.liveEvents : rules.studioEvents(store.today));
    var edits = liveEventsOn() ? {} : store.eventEdits || {};
    var rows = source.map(function (row) {
      var edit = edits[row.id];
      var raw = edit ? Object.assign({}, row, edit) : row;
      return withEventExtras(rules.decorateEvent(raw), raw);
    });
    if (liveEventsOn()) return rules.sortStaffEvents(rows);
    var ids = {};
    rows.forEach(function (row) { ids[row.id] = true; });
    (store.extraEvents || []).forEach(function (row) {
      if (!row || ids[row.id]) return;
      rows.push(withEventExtras(rules.decorateEvent(row), row));
    });
    var removed = store.eventRemoved || {};
    var kept = rows.filter(function (row) { return !removed[row.id]; });
    return rules.sortStaffEvents(rules.assignPublicLinks(kept));
  }

  function isPrivateLessonEvent(row) {
    if (!row) return false;
    if (row.instructorId || row.instructor_id) return true;
    return /private\s+lesson/i.test(String(row.title || row.name || ''));
  }

  var HQ_FILL_LIMIT = 8;
  var HQ_PRIVATE_LESSON_TITLE = /\bprivate\s*lesson/i;

  function hqFillIsPrivateLesson(row) {
    if (!row) return false;
    if (isPrivateLessonEvent(row)) return true;
    var kind = String(row.eventType || row.type || row.category || '').toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (kind === 'private lesson' || kind === 'privatelesson' || kind === 'private' || kind === 'semi private' || kind === 'semi private lesson') return true;
    return HQ_PRIVATE_LESSON_TITLE.test(String(row.name || row.title || ''));
  }

  function hqFillEvents(rows) {
    return (rows || []).filter(function (row) {
      return !hqFillIsPrivateLesson(row);
    }).slice().sort(function (a, b) {
      var startA = String((a && (a.startsOn || a.date)) || '');
      var startB = String((b && (b.startsOn || b.date)) || '');
      if (startA !== startB) return startA.localeCompare(startB);
      return String((a && (a.name || a.title)) || '').localeCompare(String((b && (b.name || b.title)) || ''));
    });
  }

  function listedEvents() {
    var draftsOnly = ui.eventFilter === 'drafts';
    var filter = ui.eventFilter === 'portal' ? 'portal' : (ui.eventFilter === 'school' ? 'school' : 'all');
    return rules.filterStudioEvents(catalogEvents(), filter, schoolId()).filter(function (row) {
      if (isPrivateLessonEvent(row)) return false;
      if (draftsOnly && row.published) return false;
      if (ui.eventFilter === 'goninja') {
        var ninja = String(row.locationId || '').indexOf('goninja') === 0 || row.brand === 'goninja';
        if (!ninja) return false;
      }
      // An event for every school belongs to its own side. A Go Ninja one never shows at a LVLUP school, or the reverse.
      return eventInView(row);
    }).sort(function (a, b) {
      return (b.featured ? 1 : 0) - (a.featured ? 1 : 0);
    });
  }

  function openEventEditor(id, silent) {
    ui.eventTyped = false;
    ui.eventEditor = id || 'new';
    ui.portalTouched = false;
    var row = id && id !== 'new' ? catalogEvents().filter(function (item) { return item.id === id; })[0] : null;
    if (id && id !== 'new' && !row) ui.eventEditor = '';
    if (row) {
      ui.eventName = row.title;
      ui.eventType = row.type;
      ui.eventDate = row.date;
      ui.eventTime = row.time;
      ui.eventLocation = row.locationId;
      ui.eventPortal = row.showInLvlupMemberPortal === true;
      ui.eventAllSchools = row.allSchools === true || row.all_schools === true || !row.locationId;
      ui.eventSlug = row.slug || '';
      ui.eventCapacity = row.capacity || (liveEventsOn() ? '' : 16);
      ui.eventMemberPrice = priceBox(row.memberPriceCents);
      ui.eventGuestPrice = priceBox(row.nonMemberPriceCents);
      ui.eventAudience = row.audience === 'members' ? 'members' : 'public';
      ui.eventPrograms = (row.eligiblePrograms || []).slice();
      ui.eventOpens = row.registrationOpensOn || row.date;
      ui.eventCloses = row.registrationClosesOn || row.endDate || row.date;
      ui.eventPromo = row.promoCode || '';
      ui.eventWaiver = row.waiverRequired === true;
      ui.eventBlurb = row.blurb || '';
      ui.eventEndDate = row.endDate || row.date || '';
      ui.eventEndTime = row.endTime || '';
      ui.eventPhoto = row.photoUrl || row.photo || '';
      ui.eventFeatured = row.featured === true;
      ui.eventHidden = row.hiddenFromStudents === true;
      ui.eventNoBlock = row.blocksLessons === false;
      ui.eventRankAdvancement = row.rankAdvancement === true;
      ui.eventTournament = row.tournament === true;
      ui.eventAttendance = Object.assign({}, row.attendanceMap || {});
      ui.eventSpots = row.spotsDisplay || 'precise';
      ui.eventTiers = (row.tiers || []).map(function (t) {
        return { id: t.id || '', name: t.name || '', price: ((Number(t.amountCents) || 0) / 100).toFixed(2), memberOnly: t.memberOnly === true, cap: t.capacity == null ? '' : String(t.capacity) };
      });
    } else if (ui.eventEditor === 'new') {
      ui.eventName = '';
      ui.eventType = 'Summer Camp';
      ui.eventDate = store.today;
      ui.eventTime = '09:00';
      ui.eventLocation = schoolId();
      ui.eventPortal = rules.defaultShowInLvlupMemberPortal(schoolId(), 'Summer Camp');
      ui.eventAllSchools = false;
      ui.eventSlug = '';
      ui.eventCapacity = liveEventsOn() ? '' : 16;
      // Blank until somebody types a price. A price nobody typed must not be saved as free.
      ui.eventMemberPrice = liveEventsOn() ? '' : '0.00';
      ui.eventGuestPrice = liveEventsOn() ? '' : '0.00';
      ui.eventAudience = 'public';
      ui.eventPrograms = [];
      ui.eventOpens = store.today;
      ui.eventCloses = store.today;
      ui.eventPromo = '';
      ui.eventWaiver = false;
      ui.eventBlurb = '';
      ui.eventEndDate = store.today;
      ui.eventEndTime = '';
      ui.eventPhoto = '';
      ui.eventFeatured = false;
      ui.eventHidden = false;
      ui.eventNoBlock = false;
      ui.eventRankAdvancement = false;
      ui.eventTournament = false;
      ui.eventAttendance = {};
      ui.eventSpots = 'precise';
      ui.eventTiers = [];
    }
    if (!silent) {
      render();
      var form = document.querySelector('.event-editor');
      if (form && form.scrollIntoView) form.scrollIntoView({ block: 'nearest' });
    }
  }

  function syncPortalDefault() {
    ui.eventPortal = rules.defaultShowInLvlupMemberPortal(ui.eventLocation, ui.eventType);
    ui.portalTouched = false;
  }

  function eventOption(value, label, current) {
    return '<option value="' + esc(value) + '"' + (value === current ? ' selected' : '') + '>' + esc(label) + '</option>';
  }

  function captureEventEditorDraft() {
    if (!document.querySelector('.event-editor')) return;
    ui.eventName = (document.getElementById('event-name') || {}).value || ui.eventName;
    ui.eventType = (document.getElementById('event-type') || {}).value || ui.eventType;
    ui.eventLocation = (document.getElementById('event-location') || {}).value || ui.eventLocation;
    ui.eventDate = (document.getElementById('event-date') || {}).value || ui.eventDate;
    ui.eventTime = (document.getElementById('event-time') || { value: ui.eventTime }).value;
    ui.eventEndDate = (document.getElementById('event-end-date') || {}).value || ui.eventEndDate;
    ui.eventEndTime = (document.getElementById('event-end-time') || {}).value || '';
    ui.eventSlug = (document.getElementById('event-slug') || {}).value || '';
    ui.eventCapacity = (document.getElementById('event-capacity') || { value: ui.eventCapacity }).value;
    ui.eventAudience = (document.getElementById('event-audience') || {}).value || ui.eventAudience;
    var membersEl = document.getElementById('event-members');
    if (membersEl) ui.eventAudience = membersEl.checked ? 'members' : 'public';
    ui.eventMemberPrice = (document.getElementById('event-member-price') || { value: ui.eventMemberPrice }).value;
    ui.eventGuestPrice = (document.getElementById('event-guest-price') || { value: ui.eventGuestPrice }).value;
    ui.eventOpens = (document.getElementById('event-opens') || {}).value || ui.eventOpens;
    ui.eventCloses = (document.getElementById('event-closes') || {}).value || ui.eventCloses;
    ui.eventPromo = (document.getElementById('event-promo') || {}).value || '';
    ui.eventWaiver = !!((document.getElementById('event-waiver') || {}).checked);
    ui.eventBlurb = (document.getElementById('event-blurb') || {}).value || '';
    ui.eventPhoto = (document.getElementById('event-photo') || {}).value || '';
    ui.eventSpots = (document.getElementById('event-spots') || {}).value || ui.eventSpots;
    ui.eventPortal = !!((document.getElementById('event-portal') || {}).checked);
    ui.eventHidden = !!((document.getElementById('event-hidden') || {}).checked);
    ui.eventNoBlock = !!((document.getElementById('event-no-block') || {}).checked);
    ui.eventFeatured = !!((document.getElementById('event-featured') || {}).checked);
    ui.eventRankAdvancement = !!((document.getElementById('event-rank-advancement') || {}).checked);
    ui.eventTournament = !!((document.getElementById('event-tournament') || {}).checked);
    var programs = [];
    document.querySelectorAll('[data-program]').forEach(function (box) {
      if (box.checked) programs.push(box.getAttribute('data-program'));
    });
    ui.eventPrograms = programs;
    if (typeof syncTiersFromDom === 'function') syncTiersFromDom();
  }

  function eventEditor() {
    if (!ui.eventEditor) return '';
    var types = rules.staffEventTypes();
    var editing = ui.eventEditor !== 'new';
    var preview = rules.decorateEvent({
      id: 'preview',
      title: ui.eventName || 'Event',
      type: ui.eventType,
      date: ui.eventDate || store.today,
      time: ui.eventTime || '09:00',
      locationId: ui.eventLocation,
      showInLvlupMemberPortal: ui.eventPortal === true,
    });
    var livePill = rules.isCrossBrandLvlupOffer(preview) ? '<span class="badge portal">Shown to LVLUP members</span>' : '';
    function group(title, body, hint) {
      return '<div class="ev-form-group"><h3 class="ev-form-head">' + esc(title) + '</h3>' +
        (hint ? '<p class="meta ev-form-hint">' + esc(hint) + '</p>' : '') + body + '</div>';
    }
    var basics = '<label>Name<input id="event-name" value="' + esc(ui.eventName) + '" placeholder="Summer Camp"></label>' +
      '<div class="event-grid"><label>Type<select id="event-type">' + types.map(function (type) {
        return eventOption(type, type, ui.eventType);
      }).join('') + '</select></label>' +
      '<label>Location<select id="event-location">' + (sideNow() === 'both' ? eventOption('all', 'All schools', ui.eventLocation) : '') + previewSchools().filter(function (row) { return inSide(row.id, ui.eventLocation); }).map(function (row) {
        return eventOption(row.id, row.name, ui.eventLocation);
      }).join('') + '</select></label></div>' +
      (tournamentDesk() ? tournamentDesk().editorNote(ui.eventType, editing ? ui.eventEditor : '', editing ? catalogEvents().filter(function (row) { return row.id === ui.eventEditor; })[0] : { locationId: ui.eventLocation }, canPublish()) : '');
    var when = '<div class="event-grid"><label>Start date<input id="event-date" type="date" value="' + esc(ui.eventDate) + '"></label>' +
      '<label>Start time<input id="event-time" type="time" value="' + esc(ui.eventTime) + '"></label></div>' +
      '<div class="event-grid"><label>End date<input id="event-end-date" type="date" value="' + esc(ui.eventEndDate) + '"></label>' +
      '<label>End time<input id="event-end-time" type="time" value="' + esc(ui.eventEndTime) + '"></label></div>';
    var media = '<label>Add photo<input id="event-photo" value="' + esc(ui.eventPhoto) + '" placeholder="https://… or a storage path" autocomplete="off"></label>' +
      '<p class="meta">' + (liveEventsOn() ? 'Paste a web link to a picture.' : 'A link or storage path. The image is referenced, not uploaded from this preview.') + '</p>' +
      '<label>Availability display<select id="event-spots">' +
        eventOption('precise', 'Show precise spots left', ui.eventSpots) +
        eventOption('half', 'Show 50% of actual (look busy)', ui.eventSpots) +
        eventOption('limited', 'Show “Limited space available”', ui.eventSpots) +
        eventOption('none', 'Show nothing', ui.eventSpots) +
      '</select></label>' +
      '<p class="meta">Cosmetic only. Booking always stops at the true capacity.</p>';
    var ninjaSide = sideNow() === 'goninja';
    var visibility = '<fieldset class="event-who"><legend>Who can see &amp; register</legend>' +
      '<label class="checkline"><input type="radio" name="event-all-schools" value="location"' + (ui.eventAllSchools ? '' : ' checked') + '>This location only</label>' +
      '<label class="checkline"><input type="radio" name="event-all-schools" value="all"' + (ui.eventAllSchools ? ' checked' : '') + '>' + (ninjaSide ? 'Both Go Ninja locations' : 'All LVLUP schools') + '</label>' +
      '<p class="meta">' + (ninjaSide ? 'Only the families of that location can sign up, or the families of Waunakee and Verona. The event stays where it is.' : 'This location only keeps the host school as the venue and limits members to that school. All LVLUP schools keeps the host venue and opens the event to members at Waunakee, Verona, East Madison, and DeForest.') + '</p></fieldset>' +
      '<label class="portal-toggle"><input id="event-portal" type="checkbox"' + (ui.eventPortal ? ' checked' : '') + '>' +
      '<span><strong>Also show in LVLUP Member Portal</strong>' + livePill +
      '<small>On by default for Summer Camp and Parents\' Night Out at Go Ninja Waunakee and Go Ninja Verona. You can change it for any event.</small></span></label>' +
      '<label class="checkline"><input id="event-hidden" type="checkbox"' + (ui.eventHidden ? ' checked' : '') + '>Hide from students (keep off the member site)</label>' +
      // Only where the server knows the box (it sends blocksLessons with each event).
      (liveEventsOn() && catalogEvents().some(function (item) { return item.blocksLessons != null; })
        ? '<label class="checkline"><input id="event-no-block" type="checkbox"' + (ui.eventNoBlock ? ' checked' : '') + '>Does not block private lessons (a contest or a spirit week that uses no room)</label>' : '') +
      '<label class="checkline"><input id="event-featured" type="checkbox"' + (ui.eventFeatured ? ' checked' : '') + '>Featured (pin to the top)</label>';
    var rankBlock = liveEventsOn() ? window.CrmEventsLive.toggles(ui.eventRankAdvancement === true, ui.eventTournament === true) + eventTierEditor() : (window.CrmRankEvents ? window.CrmRankEvents.editorHtml({
        rankAdvancement: ui.eventRankAdvancement === true,
        tournament: ui.eventTournament === true,
        attendance: ui.eventAttendance || {},
        tourneyPicks: ui.eventTour || {},
        people: deskPeople(),
        esc: esc,
      }) : '') + eventTierEditor();
    return '<form class="card event-editor" role="dialog" aria-labelledby="event-editor-title" data-event-editor="' + esc(ui.eventEditor) + '">' +
      '<h2 id="event-editor-title">' + (editing ? 'Edit event' : 'New event') + '</h2>' +
      group('Basics', basics) +
      group('When', when) +
      group('Capacity & booking', eventBookingFields()) +
      group('Photo & display', media) +
      group('Visibility', visibility) +
      (rankBlock ? group('Advanced', rankBlock, liveEventsOn() ? '' : 'Rank advancement, tournament credit, and plan/tier access.') : '') +
      '<div class="event-actions"><button type="button" class="big primary" data-act="event-save">' + (editing ? 'Save event' : liveEventsOn() ? 'Save as draft' : 'Add event') + '</button>' +
      '<button type="button" class="big" data-act="event-cancel">Cancel</button>' +
      (editing ? '<button type="button" class="big danger" data-act="event-delete" data-id="' + esc(ui.eventEditor) + '">Delete</button>' : '') +
      '</div></form>';
  }

  /** "No price set", with a way to say it is free, on an event that is not over. */
  function priceNoteFor(row) {
    return liveEventsOn() && !row.tournamentOn && (row.endDate || row.date) >= store.today ? window.CrmEventsLive.priceNote(row, esc, can('events')) : '';
  }

  function eventCard(row) {
    var placeName = row.locationId ? (uiLib.school(row.locationId).name || row.locationId) : 'All schools';
    var place = uiLib.school(row.locationId);
    var when = rules.prettyDate(row.date) + (row.endDate && row.endDate !== row.date ? ' – ' + rules.prettyDate(row.endDate) : '') + ' · ' + rules.prettyTime(row.time);
    var pill = rules.isCrossBrandLvlupOffer(row)
      ? '<span class="badge portal">Shown to LVLUP members</span>'
      : '';
    var featured = row.featured ? '<span class="badge portal">Featured</span>' : '';
    var hidden = row.hiddenFromStudents ? '<span class="badge">Hidden</span>' : '';
    var openAll = row.allSchools === true || row.all_schools === true || !row.locationId;
    var scopeBadge = openAll
      ? '<span class="badge">All LVLUP schools</span>'
      : '<span class="badge">' + esc(placeName) + ' only</span>';
    var rankPills = window.CrmRankEvents ? window.CrmRankEvents.eventBadges(row, esc) : '';
    var rankLines = (row.rankEventPreview || []).filter(function (item) {
      return item && ((item.rank && (item.rank.reason === 'advanced' || item.rank.reason === 'not_eligible')) || (item.tournament && item.tournament.reason === 'recorded'));
    }).map(function (item) {
      var who = deskPeople().filter(function (person) { return person.id === item.memberId; })[0];
      var name = who ? who.first + ' ' + who.last : item.memberId;
      var bits = [];
      if (item.rank && item.rank.reason === 'not_eligible') bits.push('Rank advancement · not eligible, rank unchanged');
      if (item.rank && item.rank.application) bits.push('Rank advancement · ' + item.rank.application.fromLabel + ' → ' + item.rank.application.toLabel);
      if (item.tournament && item.tournament.credit && item.tournament.credit.counted) bits.push('Tournament credit · rank not changed by this toggle');
      return '<button type="button" class="rowbtn" data-act="open" data-id="' + esc(item.memberId) + '"><span><strong>' + esc(name) + '</strong><span class="meta">' + esc(bits.join(' · ')) + '</span></span></button>';
    }).join('');
    return '<article class="card event-card ' + (row.brand === 'goninja' ? 'goninja' : 'lvlup') + '">' +
      '<span class="ev-swatch" style="--ev:' + eventLocColor(row.locationId) + '" aria-hidden="true"></span>' +
      '<div class="event-pills"><span class="badge">' + esc(row.type) + '</span>' + scopeBadge + pill + featured + hidden + rankPills + '</div>' +
      '<h3>' + esc(row.title) + '</h3>' +
      '<div>' + esc(when) + '</div>' +
      '<div class="meta">' + esc(placeName) + (place.city ? ' · ' + place.city : '') + '</div>' +
      '<p>' + esc(row.blurb || '') + '</p>' +
      (window.CrmEventsLive.link(row).url ? '<p class="meta share-link">' + esc(row.publicUrl) + '</p>' : '') + priceNoteFor(row) + window.CrmEventsLive.linkNote(row, esc) +
      (rankLines ? '<div class="stack">' + rankLines + '</div>' : '') +
      '<div class="event-actions"><button type="button" class="big" data-act="event-edit" data-id="' + esc(row.id) + '">Edit</button>' +
      window.CrmEventsLive.copyButton(row, esc) +
      '<button type="button" class="big" data-act="event-jump" data-id="' + esc(row.id) + '">Event details</button></div></article>';
  }

  /** What the price box shows. Blank when nobody set a price, because 0.00 is free. */
  function priceBox(cents) { return cents == null ? '' : ((Number(cents) || 0) / 100).toFixed(2); }
  /** Null for a blank box, so it is saved as "no price" and not as free. */
  function priceOrBlank(value) { return /\d/.test(String(value || '')) ? dollarsToCents(value) : null; }

  function dollarsToCents(value) {
    var n = Number(String(value || '').replace(/[^0-9.]/g, ''));
    if (!isFinite(n) || n < 0) return 0;
    return Math.round(n * 100);
  }

  // Optional named price tiers (events-admin migration 073). A repeatable editor;
  // the public booking page lists the active tiers and the booker picks one.
  function eventTierEditor() {
    var rows = (ui.eventTiers || []).map(function (t, i) {
      return '<div class="tier-row" data-tier-row="' + i + '" data-tier-id="' + esc(t.id || '') + '">' +
        '<input class="tier-name" placeholder="Early bird" value="' + esc(t.name || '') + '">' +
        '<input class="tier-price" inputmode="decimal" placeholder="Price" value="' + esc(t.price || '') + '">' +
        '<input class="tier-cap" inputmode="numeric" placeholder="cap" value="' + esc(t.cap || '') + '">' +
        '<label class="checkline tier-member"><input type="checkbox" class="tier-member-only"' + (t.memberOnly ? ' checked' : '') + '>Members</label>' +
        '<button type="button" class="textbtn tier-remove" data-act="event-tier-remove" data-i="' + i + '" aria-label="Remove tier">✕</button>' +
        '</div>';
    }).join('');
    return '<fieldset class="tier-editor"><legend>Price tiers (optional)</legend>' +
      '<p class="meta">Name a few options (Early bird, Regular, Competitor, Spectator). The public page lets the booker pick one. Leave empty to use the member / guest price.</p>' +
      rows +
      '<button type="button" class="textbtn" data-act="event-tier-add">＋ Add tier</button></fieldset>';
  }

  function syncTiersFromDom() {
    var rows = document.querySelectorAll('[data-tier-row]');
    if (!rows.length) return;
    var next = [];
    rows.forEach(function (row) {
      next.push({
        id: row.getAttribute('data-tier-id') || '',
        name: (row.querySelector('.tier-name') || {}).value || '',
        price: (row.querySelector('.tier-price') || {}).value || '',
        cap: (row.querySelector('.tier-cap') || {}).value || '',
        memberOnly: !!((row.querySelector('.tier-member-only') || {}).checked),
      });
    });
    ui.eventTiers = next;
  }

  // Map the editor rows to the admin API tier shape; blank-name rows are dropped.
  function tiersForSave() {
    return (ui.eventTiers || []).filter(function (t) { return String(t.name || '').trim(); }).map(function (t, i) {
      var cap = String(t.cap || '').trim();
      return {
        // The saved option this row edits, so its limit keeps counting the people who already paid for it.
        id: t.id || undefined,
        name: String(t.name).trim(),
        amountCents: priceOrBlank(t.price),
        memberOnly: t.memberOnly === true,
        capacity: cap === '' ? null : Math.max(0, Number(cap) || 0),
        sort: i,
      };
    });
  }

  // Map a staff-desk event row to the admin API location: All / company-wide → null.
  function eventAdminLoc(row) {
    if (row && row.locationAll) return null;
    var id = row ? row.locationId : '';
    return id ? id : null;
  }

  /** How families pay, from the switch in that school's settings. */
  function eventFeeNote() {
    var paying = ui.payOnlineSchools || [];
    var every = ui.eventLocation === 'all' || ui.eventAllSchools;
    if (every && paying.length) return 'When there is a fee, families pay when they sign up online if their school takes event payments online. Everyone else is told to call the school.';
    if (!every && paying.indexOf(ui.eventLocation) >= 0) return 'When there is a fee, families and guests pay it when they sign up online.';
    return 'When there is a fee, families are told to call the school to sign up and pay.';
  }

  /** What the two price boxes mean as they are typed. A price option counts as a price. */
  function editorPriceNote() {
    // A tournament with prices of its own does not use the two boxes.
    if (catalogEvents().some(function (row) { return row.id === ui.eventEditor && row.tournamentOn; })) return '';
    return window.CrmEventsLive.typedPriceNote({
      memberPriceCents: priceOrBlank(ui.eventMemberPrice), nonMemberPriceCents: priceOrBlank(ui.eventGuestPrice), membersOnly: ui.eventAudience === 'members',
      tiers: tiersForSave().filter(function (tier) { return tier.amountCents != null; }),
    }, esc);
  }

  function paintPriceNote() {
    var note = document.getElementById('event-price-note');
    if (!note) return;
    ui.eventMemberPrice = document.getElementById('event-member-price').value;
    ui.eventGuestPrice = document.getElementById('event-guest-price').value;
    ui.eventAudience = document.getElementById('event-members').checked ? 'members' : 'public';
    syncTiersFromDom();
    var words = editorPriceNote();
    if (note.innerHTML !== words) note.innerHTML = words;
  }

  /** "Make it free" in the form fills only the blank boxes. Nothing is saved until Save. */
  function fillFreePrices() {
    ['event-member-price', 'event-guest-price'].forEach(function (id) {
      var box = document.getElementById(id);
      if (box && priceOrBlank(box.value) == null) box.value = '0.00';
    });
    ui.eventTyped = true;
    paintPriceNote();
  }

  function eventBookingFields() {
    if (liveEventsOn()) {
      return '<label>Number of spots<input id="event-capacity" inputmode="numeric" value="' + esc(ui.eventCapacity) + '" placeholder="No limit"></label>' +
        '<div class="event-grid"><label>Member price<input id="event-member-price" inputmode="decimal" placeholder="Not set" value="' + esc(ui.eventMemberPrice) + '"></label>' +
        '<label>Guest price<input id="event-guest-price" inputmode="decimal" placeholder="Not set" value="' + esc(ui.eventGuestPrice) + '"></label></div>' +
        '<div id="event-price-note" role="status">' + editorPriceNote() + '</div>' +
        '<p class="meta" id="event-fee-note">0 is free. Blank is not. ' + esc(eventFeeNote()) + '</p>' + window.CrmEventsLive.membersBox(ui.eventAudience === 'members') +
        '<label>Description<textarea id="event-blurb">' + esc(ui.eventBlurb) + '</textarea></label>';
    }
    var programs = rules.eventPrograms.map(function (id) {
      var on = ui.eventPrograms.indexOf(id) >= 0;
      var label = rules.eventProgramLabel(id);
      return '<label class="checkline"><input type="checkbox" data-program="' + esc(id) + '"' + (on ? ' checked' : '') + '>' + esc(label) + '</label>';
    }).join('');
    return '<label>Public link<input id="event-slug" value="' + esc(ui.eventSlug) + '" placeholder="parents-night-out-2026-12-04" autocomplete="off"></label>' +
      '<p class="meta">Lowercase letters, numbers, and hyphens. The date is added when this is blank.</p>' +
      '<div class="event-grid"><label>Capacity<input id="event-capacity" inputmode="numeric" value="' + esc(ui.eventCapacity) + '"></label>' +
      '<label>Who can book<select id="event-audience"><option value="public"' + (ui.eventAudience === 'public' ? ' selected' : '') + '>Open to the public</option><option value="members"' + (ui.eventAudience === 'members' ? ' selected' : '') + '>Members only</option></select></label></div>' +
      '<div class="event-grid"><label>Member price<input id="event-member-price" inputmode="decimal" value="' + esc(ui.eventMemberPrice) + '"></label>' +
      '<label>Guest price<input id="event-guest-price" inputmode="decimal" value="' + esc(ui.eventGuestPrice) + '"></label></div>' +
      '<p class="meta">0 is Included. Nothing is charged from this preview.</p>' +
      '<fieldset class="program-picks"><legend>Eligible programs</legend>' + programs + '<p class="meta">Leave every box off to allow every program.</p></fieldset>' +
      '<div class="event-grid"><label>Registration opens<input id="event-opens" type="date" value="' + esc(ui.eventOpens) + '"></label>' +
      '<label>Registration closes<input id="event-closes" type="date" value="' + esc(ui.eventCloses) + '"></label></div>' +
      '<label>Promo code<input id="event-promo" value="' + esc(ui.eventPromo) + '" placeholder="CAMP10" autocomplete="off"></label>' +
      '<label class="checkline"><input id="event-waiver" type="checkbox"' + (ui.eventWaiver ? ' checked' : '') + '>Waiver required</label>' +
      '<label>Description<textarea id="event-blurb">' + esc(ui.eventBlurb) + '</textarea></label>';
  }

  // A persisted event id is a real UUID; sample / local ids are not. Live register /
  // cancel calls (gated by EVENT_REGISTRATION_ENABLED on the API) run only then.
  function isLiveUuid(id) {
    return uiLib.dataMode() === 'live' && !!uiLib.token() &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(id));
  }

  // Seed a working roster from the sample registered/waitlist counts so the sheet opens
  // populated; staff then add or remove on top. Lives in `store` so demo edits persist.
  // Live mode never uses this — the real roster comes from GET /v1/events/:id/roster.
  function rosterSeed(row) {
    var seed = 0;
    var id = String(row.id || '');
    var i;
    for (i = 0; i < id.length; i++) seed = (seed + id.charCodeAt(i) * (i + 1)) % 997;
    var list = [];
    var mc = Number(row.memberPriceCents) || 0;
    var n = Number(row.registered) || 0;
    for (i = 0; i < n; i++) list.push({ rid: 'seed-' + row.id + '-' + i, kind: 'member', name: rules.samplePersonName(seed + i), memberId: null, status: 'registered', priceCents: mc });
    var wait = Number(row.waitlist) || 0;
    for (i = 0; i < wait; i++) list.push({ rid: 'seedw-' + row.id + '-' + i, kind: 'member', name: rules.samplePersonName(seed + 100 + i), memberId: null, status: 'waitlisted', priceCents: mc });
    return list;
  }

  function rosterUsesLiveApi(row) {
    return uiLib.dataMode() === 'live' && !!row;
  }

  function rosterLiveUuid(id) {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(id || ''));
  }

  function rosterKindOf(kind) {
    return kind === 'member' ? 'member' : 'guest';
  }

  function mapLiveRosterAttendee(row, eventRow) {
    var kind = rosterKindOf(row && row.kind);
    var price = kind === 'guest' ? (listPriceFor(eventRow || {}, 'guest') || 0) : (listPriceFor(eventRow || {}, 'member') || 0);
    return {
      rid: String((row && (row.id || row.rid)) || ''),
      kind: kind,
      name: String((row && row.name) || 'Guest'),
      memberId: row && row.memberId ? String(row.memberId) : null,
      status: row && (row.status === 'waitlisted' || row.status === 'cancelled') ? row.status : 'registered',
      priceCents: price,
      rankLabel: row && (row.rank_label || row.rankLabel) ? String(row.rank_label || row.rankLabel) : '',
      homeLocationId: row && (row.home_location_id || row.homeLocationId) ? String(row.home_location_id || row.homeLocationId) : '',
      registeredAt: row && (row.registered_at || row.registeredAt) ? String(row.registered_at || row.registeredAt) : '',
      payment: row && row.payment ? row.payment : null,
      unpaid: row && row.unpaid ? row.unpaid : null,
    };
  }

  function rosterLoadState(eventId) {
    ui.eventRosterLoad = ui.eventRosterLoad || {};
    return ui.eventRosterLoad[eventId] || { status: '', error: '' };
  }

  function setRosterLoadState(eventId, status, error) {
    ui.eventRosterLoad = ui.eventRosterLoad || {};
    ui.eventRosterLoad[eventId] = { status: status, error: error || '' };
  }

  function loadLiveEventRoster(eventId, done) {
    var row = catalogEvents().filter(function (item) { return item.id === eventId; })[0];
    if (!row || !rosterUsesLiveApi(row)) {
      if (done) done();
      return;
    }
    if (!rosterLiveUuid(eventId)) {
      setRosterLoadState(eventId, 'error', 'This event is not saved to the CRM yet.');
      if (done) done();
      else render();
      return;
    }
    if (!uiLib.token()) {
      setRosterLoadState(eventId, 'error', 'Sign in to see your students.');
      if (done) done();
      else render();
      return;
    }
    setRosterLoadState(eventId, 'loading', '');
    uiLib.api('/v1/events/' + encodeURIComponent(eventId) + '/roster').then(function (res) {
      if (ui.eventFocus && ui.eventFocus !== eventId) return;
      if (res.offline) {
        setRosterLoadState(eventId, 'error', liveDesk()
          ? 'The CRM did not answer. The roster could not be loaded.'
          : 'The desk is offline. The roster could not be loaded.');
      } else if (!res.ok) {
        var message = res.body && res.body.error && res.body.error.message;
        setRosterLoadState(eventId, 'error', message || 'The roster could not be loaded.');
      } else {
        var body = res.body || {};
        var source = Array.isArray(body.attendees) ? body.attendees : [];
        store.eventRoster = store.eventRoster || {};
        store.eventRoster[eventId] = source.map(function (item) { return mapLiveRosterAttendee(item, row); });
        // The event rows are built again on every draw, so what came with the roster is kept here.
        ui.eventRosterLive = ui.eventRosterLive || {};
        ui.eventRosterLive[eventId] = { checking: Array.isArray(body.checking) ? body.checking : [], taken: Number(body.registered) || 0, canMessage: body.canMessage === true };
        if (body.registered != null) row.registered = Number(body.registered) || 0;
        if (body.capacity != null) row.capacity = body.capacity;
        setRosterLoadState(eventId, 'ready', '');
        save();
      }
      if (done) done();
      else {
        ui.holdScroll = true;
        render();
      }
    });
  }

  function rosterAttendeesFor(row) {
    store.eventRoster = store.eventRoster || {};
    if (rosterUsesLiveApi(row)) {
      if (!store.eventRoster[row.id]) store.eventRoster[row.id] = [];
      return store.eventRoster[row.id];
    }
    if (!store.eventRoster[row.id]) store.eventRoster[row.id] = rosterSeed(row);
    return store.eventRoster[row.id];
  }

  /** An event with price options costs what they cost, whatever its own price says. */
  function rosterPrice(row) {
    // A tournament without its prices yet is not free.
    if (row.tournamentOn) return 'Tournament prices';
    if (tournamentDesk() && tournamentDesk().mine(row) && !row.nonMemberPriceCents && !row.memberPriceCents) return 'No prices yet';
    var prices = (row.tiers || []).map(function (tier) { return Number(tier.amountCents) || 0; }).sort(function (a, b) { return a - b; });
    if (!prices.length) return window.CrmEventsLive.rosterPrice(row) || rules.priceLabel(row.nonMemberPriceCents);
    var low = prices[0], high = prices[prices.length - 1];
    return low === high ? rules.priceLabel(low) : low ? rules.priceLabel(low) + ' to ' + rules.priceLabel(high) : 'Up to ' + rules.priceLabel(high);
  }
  function rosterHeld(row) {
    var live = rosterUsesLiveApi(row) && ui.eventRosterLive && ui.eventRosterLive[row.id];
    return live ? live.checking : [];
  }

  function heldCount(row) {
    return rosterHeld(row).reduce(function (sum, order) { return sum + (order.names || []).length; }, 0);
  }

  function rosterActiveCount(row) {
    var list = store.eventRoster && store.eventRoster[row.id];
    if (list) return list.filter(function (a) { return a.status === 'registered'; }).length + heldCount(row);
    return Math.max(0, Number(row.registered) || 0);
  }

  function moveTargetFromRow(row) {
    var cap = Math.max(0, Number(row.capacity) || 0);
    var active = rosterActiveCount(row);
    var full = cap > 0 && active >= cap;
    return {
      id: row.id,
      title: row.title || row.name || 'Event',
      date: row.date || row.startsOn || '',
      endDate: row.endDate || row.endsOn || row.date || row.startsOn || '',
      locationId: row.locationId || '',
      locationName: row.locationName || eventLocLabel(row.locationId),
      capacity: cap || null,
      registered: active,
      full: row.full === true || full,
      spotsLeft: row.spotsLeft != null ? row.spotsLeft : (cap ? Math.max(0, cap - active) : null),
      memberPriceCents: listPriceFor(row, 'member'),
      nonMemberPriceCents: listPriceFor(row, 'guest'),
    };
  }

  function transferTargets(current) {
    var today = store.today || '';
    var school = current.locationId || '';
    var source = ui.rosterMoveTargets;
    var rows = source ? source.map(moveTargetFromRow) : catalogEvents().filter(function (row) {
      if (!row || row.id === current.id) return false;
      if (row.cancelled || row.canceled || row.cancelledAt) return false;
      var end = row.endDate || row.date;
      return !!end && end >= today;
    }).map(moveTargetFromRow);
    rows = rows.filter(function (row) { return row.id && row.id !== current.id; });
    rows.sort(function (a, b) {
      var as = school && a.locationId === school ? 0 : 1;
      var bs = school && b.locationId === school ? 0 : 1;
      if (as !== bs) return as - bs;
      return String(a.date || '').localeCompare(String(b.date || ''))
        || String(a.title || '').localeCompare(String(b.title || ''));
    });
    return rows;
  }

  function moveTargetLabel(target, school) {
    var when = rules.prettyDate(target.date);
    var place = target.locationName || eventLocLabel(target.locationId);
    var room = target.full
      ? 'Full'
      : (target.spotsLeft == null ? rules.eventRoomText(0) : rules.eventRoomText(Math.max(1, target.spotsLeft), target.spotsLeft));
    var home = school && target.locationId === school ? ' · same school' : '';
    return target.title + ' · ' + when + ' · ' + place + ' · ' + room + home;
  }

  /** Null when no price is set, which is not $0. */
  function listPriceFor(target, kind) {
    var cents = target.pays ? target.pays[kind] : kind === 'guest' ? target.nonMemberPriceCents : target.memberPriceCents;
    return cents == null ? null : Number(cents) || 0;
  }

  function priceDeltaText(delta) {
    if (delta == null) return 'One of these events has no price set. Nothing is charged or refunded. Check what is owed.';
    if (!delta) return 'The list price stays the same. Nothing is charged or refunded.';
    var abs = uiLib.money(Math.abs(delta));
    if (delta > 0) return 'The new event lists ' + abs + ' more. Nothing is charged. The difference is saved on the registration for staff to collect.';
    return 'The new event lists ' + abs + ' less. Nothing is refunded. The difference is saved on the registration for staff to handle.';
  }

  function transferDialog(row) {
    if (ui.rosterMoveEvent !== row.id || !ui.rosterMoveRid) return '';
    var list = rosterAttendeesFor(row);
    var attendee = list.filter(function (a) { return a.rid === ui.rosterMoveRid && a.status !== 'cancelled'; })[0];
    if (!attendee) return '';
    var targets = transferTargets(row);
    var selected = ui.rosterMoveTarget && targets.some(function (t) { return t.id === ui.rosterMoveTarget; })
      ? ui.rosterMoveTarget
      : (targets[0] ? targets[0].id : '');
    var target = targets.filter(function (t) { return t.id === selected; })[0];
    var options = targets.map(function (t) {
      return '<option value="' + esc(t.id) + '"' + (t.id === selected ? ' selected' : '') + '>' + esc(moveTargetLabel(t, row.locationId || '')) + '</option>';
    }).join('');
    var sourcePrice = listPriceFor(row, attendee.kind);
    var targetPrice = target ? listPriceFor(target, attendee.kind) : 0;
    var delta = target ? (targetPrice == null || sourcePrice == null ? null : targetPrice - sourcePrice) : 0;
    var price = target ? '<p class="meta">' + esc(priceDeltaText(delta)) + '</p>' : '';
    var warn = target && target.full
      ? '<p class="roster-move-warn" role="alert">This event is full. Transfer anyway only if staff should seat them over capacity. Nothing is charged or refunded.</p>'
      : '';
    var confirmLabel = target && target.full ? 'Move anyway' : 'Transfer';
    var empty = targets.length ? '' : '<p class="quiet">No other upcoming events to transfer to.</p>';
    return '<div class="card roster-move" role="dialog" aria-labelledby="roster-move-title" data-roster-move="1">' +
      '<h3 id="roster-move-title">Transfer Registration</h3>' +
      '<p>Move <strong>' + esc(attendee.name) + '</strong> from <strong>' + esc(row.title) + '</strong>. The same registration and payment stay attached.</p>' +
      empty +
      (targets.length
        ? '<label>Transfer to<select id="roster-move-target">' + options + '</select></label>' + price + warn
        : '') +
      '<div class="roster-move-actions">' +
      '<button type="button" class="big primary" data-act="roster-move-confirm" data-event="' + esc(row.id) + '" data-rid="' + esc(attendee.rid) + '"' + (target ? '' : ' disabled') + '>' + confirmLabel + '</button>' +
      '<button type="button" class="big" data-act="roster-move-close">Cancel</button></div></div>';
  }

  function rosterSignupLabel(value) {
    var raw = String(value || '');
    if (!raw) return '';
    var at = raw.length > 10 ? new Date(raw) : null;
    // The day in Wisconsin. An evening sign-up is already the next day in the stored time.
    var day = at && !isNaN(at) ? at.toLocaleDateString('en-CA', { timeZone: 'America/Chicago' }) : raw.slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(day)) return rules.prettyDate(day);
    return raw;
  }

  /** What the bank or a cardholder took back. A refund was the school's own choice, so it is not in here. */
  function takenBack(paid) { return paid ? (paid.returnedCents || 0) + (paid.disputedCents || 0) : 0; }

  /** What went back on a payment, in words. It comes off the whole payment, which can cover two people. */
  function wentBackParts(paid) {
    return [['refundedCents', 'refunded'], ['returnedCents', 'returned by the bank'], ['disputedCents', 'taken back in a card dispute']].filter(function (row) { return paid[row[0]]; })
      .map(function (row) {
        var cents = paid[row[0]];
        return uiLib.money(cents) + (cents < paid.paymentCents || paid.people > 1 ? ' of the ' + uiLib.money(paid.paymentCents) + ' payment' : '') + ' ' + row[1];
      });
  }

  function billToTake(id) {
    var who = findPerson(id);
    return who ? window.CrmUpcomingPayment.toTake(who, memberNameParts(who).name, (ui.memberDesk || {})[id]) : null;
  }

  /** The unpaid spot a Take button is on. An event for every school is paid at the student's own school. */
  function spotToTake(el) {
    var event = catalogEvents().filter(function (item) { return item.id === el.getAttribute('data-event'); })[0];
    var spot = event && rosterAttendeesFor(event).filter(function (a) { return a.rid === el.getAttribute('data-rid') && a.unpaid; })[0];
    if (!spot) return null;
    var scope = currentScope();
    var school = event.locationId || (spot.kind === 'member' ? spot.homeLocationId : '') || (scope && scope !== 'all' ? scope : '');
    return {
      id: { registrationId: spot.rid }, title: 'Event payment', desc: event.title + ' · ' + spot.name, who: spot.name, memberId: spot.kind === 'member' ? spot.memberId : '',
      cents: spot.unpaid.amountCents, fixed: false, category: String(school).indexOf('goninja') === 0 ? 'gn_events' : 'events', locationId: school,
    };
  }

  function rosterPaid(paid) {
    var out = '';
    if (paid.amountCents) {
      var gone = takenBack(paid) && takenBack(paid) + (paid.refundedCents || 0) >= paid.paymentCents;
      var back = wentBackParts(paid);
      // One person's whole payment is already said by the first words.
      if (gone && back.length === 1 && !(paid.people > 1)) back = [];
      out = '<span class="meta roster-paid"><strong>' + (!gone ? 'Paid' : paid.disputedCents ? 'Card dispute' : 'Returned by the bank') + ' ' + uiLib.money(paid.amountCents) + '</strong>' +
        [paid.methodLabel, paid.invoiceNumber].filter(Boolean).concat(back).map(function (part) { return ' · ' + esc(part); }).join('') + '</span>';
      if (paid.problem) out += '<span class="meta roster-flag">' + esc(paid.problem) + (paid.disputedCents ? '' : ' Look in Transactions first, in case somebody already did.') + '</span>';
    } else out = '<span class="meta roster-paid">Free with a promo code</span>';
    if (paid.paidBy) out += '<span class="meta roster-paid">Paid by ' + esc(paid.paidBy) + '</span>';
    return out + (paid.answers || []).map(function (row) {
      return '<span class="meta roster-paid">' + esc(row.label) + ': ' + esc(row.value) + '</span>';
    }).join('');
  }

  function eventRoster(row) {
    var live = rosterUsesLiveApi(row);
    var load = live ? rosterLoadState(row.id) : { status: 'ready', error: '' };
    if (live && load.status === 'error') {
      return '<p class="roster-error" role="alert">' + esc(load.error || 'The roster could not be loaded.') + '</p>' +
        '<button type="button" class="big" data-act="roster-reload" data-event="' + esc(row.id) + '">Try again</button>';
    }
    if (live && load.status !== 'ready') {
      return '<p class="quiet roster-status">Loading roster…</p>';
    }

    var list = rosterAttendeesFor(row);
    var active = list.filter(function (a) { return a.status === 'registered'; });
    var waits = list.filter(function (a) { return a.status === 'waitlisted'; });
    var cancelled = list.filter(function (a) { return a.status === 'cancelled'; });
    var cap = Math.max(0, Number(row.capacity) || 0);
    var checking = rosterHeld(row);
    var held = heldCount(row);
    var taken = live && ui.eventRosterLive && ui.eventRosterLive[row.id] ? ui.eventRosterLive[row.id].taken : 0;
    var left = cap ? Math.max(0, cap - Math.max(active.length + held, taken)) : null;
    var full = cap && left === 0;
    var memberCents = listPriceFor(row, 'member') || 0;
    var guestCents = listPriceFor(row, 'guest') || 0;
    // Two people on one payment are one invoice.
    var tookBack = Object.keys(active.concat(waits).reduce(function (seen, a) {
      if (takenBack(a.payment)) seen[a.payment.invoiceNumber || a.rid] = true;
      return seen;
    }, {})).length;

    var summary = '<p class="meta roster-summary">' + active.length + ' registered' +
      (held ? ' · ' + held + ' held while a payment is checked' : '') +
      (waits.length ? ' · ' + waits.length + ' waitlisted' : '') +
      (tookBack ? ' · ' + tookBack + (tookBack === 1 ? ' payment' : ' payments') + ' returned or disputed' : '') +
      ' · ' + rules.eventRoomText(cap, left) + '</p>' +
      checking.map(function (order) {
        return '<p class="roster-checking" role="status"><strong>Payment being checked</strong> ' + esc((order.names || []).join(', ')) + (order.totalCents == null ? '' : ', ' + uiLib.money(order.totalCents)) + '. ' +
          ((order.names || []).length === 1 ? 'The spot is' : 'The spots are') + ' held.' +
          (order.invoiceNumber ? ' Look for ' + esc(order.invoiceNumber) + ' in Authorize.net, then answer it under Billing, Charges to check.' : '') + '</p>';
      }).join('');

    function itemHtml(a) {
      var pill = a.status === 'waitlisted' ? '<span class="badge">Waitlisted</span>'
        : a.status === 'cancelled' ? '<span class="badge">Cancelled</span>'
        : '<span class="badge portal">Registered</span>';
      var kindTag = a.kind === 'guest' ? '<span class="meta">Guest</span>' : '';
      var rank = a.rankLabel ? '<span class="meta roster-rank">' + esc(a.rankLabel) + '</span>' : '';
      var school = a.homeLocationId ? '<span class="meta roster-school">' + esc(eventLocLabel(a.homeLocationId)) + '</span>' : '';
      var signed = rosterSignupLabel(a.registeredAt);
      var when = signed ? '<span class="meta roster-when">Signed up ' + esc(signed) + '</span>' : '';
      var flag = a.priceNote ? '<span class="meta roster-flag">' + esc(a.priceNote) + '</span>' : '';
      var meta = [rank, school, when, a.payment ? rosterPaid(a.payment) : ''].filter(Boolean).join('');
      var move = a.status !== 'cancelled' && !(live && row.tournamentOn)
        ? '<button type="button" class="textbtn roster-move-btn" data-act="roster-move" data-event="' + esc(row.id) + '" data-rid="' + esc(a.rid) + '">Move</button>'
        : '';
      var remove = a.status !== 'cancelled'
        ? '<button type="button" class="textbtn roster-x" data-act="roster-cancel" data-event="' + esc(row.id) + '" data-rid="' + esc(a.rid) + '"' + (window.CrmEventCancel && window.CrmEventCancel.asking() ? ' disabled' : '') + '>' + (window.CrmEventCancel && window.CrmEventCancel.asking() === a.rid ? 'Wait…' : 'Cancel') + '</button>'
        : '';
      var owes = a.unpaid && a.status === 'registered';
      if (owes) meta += '<span class="meta roster-flag">Not paid' + (a.unpaid.amountCents ? ', ' + uiLib.money(a.unpaid.amountCents) : '') + '</span>';
      var take = owes && can('pos', row.school || row.locationId) ? '<button type="button" class="textbtn" data-act="roster-pay" data-event="' + esc(row.id) + '" data-rid="' + esc(a.rid) + '">Take ' + (a.unpaid.amountCents ? uiLib.money(a.unpaid.amountCents) : 'payment') + '</button>' : '';
      return '<li class="roster-item' + (a.status === 'cancelled' ? ' is-cancelled' : '') + '">' +
        (liveDesk() && a.kind === 'member' && a.memberId && maySeeSchool(a.homeLocationId)
          ? '<button type="button" class="roster-who" data-act="open-member" data-id="' + esc(a.memberId) + '" data-name="' + esc(a.name) + '" data-school="' + esc(a.homeLocationId) + '"><strong>' + esc(a.name) + '</strong>' + kindTag + meta + flag + '</button>'
          : '<span class="roster-who"><strong>' + esc(a.name) + '</strong>' + kindTag + meta + flag + '</span>') +
        '<span class="roster-end">' + pill + take + move + remove + '</span></li>';
    }
    var activeItems = active.concat(waits).map(itemHtml).join('');
    var cancelledBlock = cancelled.length
      ? '<details class="roster-cancelled"><summary>Cancelled (' + cancelled.length + ')</summary>' +
        '<ul class="roster-list">' + cancelled.map(itemHtml).join('') + '</ul></details>'
      : '';

    var bits = [];
    if (memberCents) bits.push('Members ' + uiLib.money(memberCents));
    if (guestCents) bits.push('Guests ' + uiLib.money(guestCents));
    var priceNote = bits.length
      ? '<p class="meta roster-price">' + esc(bits.join(' · ')) + '. Adding someone does not charge them. Use the Take button next to their name on the roster.</p>'
      : '';

    var mode = ui.rosterAdd;
    var form;
    if (mode === 'member') {
      var opts = live ? '' : roster().slice(0, 200).map(function (m) {
        return '<option value="' + esc(m.id) + '">' + esc(m.first + ' ' + m.last) + '</option>';
      }).join('');
      form = '<div class="roster-add">' + (live ? rosterFindHtml(row, list) : '<label>Member<select id="roster-member"><option value="">Pick a member…</option>' + opts + '</select></label>') + priceNote +
        '<div class="roster-add-actions"><button type="button" class="big primary" data-act="roster-register" data-event="' + esc(row.id) + '" data-kind="member"' + (live && !rosterFind(row.id).pick ? ' disabled' : '') + '>Add to roster</button>' +
        '<button type="button" class="big" data-act="roster-mode" data-mode="">Cancel</button></div></div>';
    } else if (mode === 'guest') {
      form = '<div class="roster-add"><label>Guest name<input id="roster-guest-name" type="text" placeholder="Walk-in name" maxlength="60"></label>' +
        '<div class="roster-add-grid"><label>Email <span class="meta">(optional)</span><input id="roster-guest-email" type="email" placeholder="for the sign-up email"></label>' +
        '<label>Age <span class="meta">(optional)</span><input id="roster-guest-age" type="number" min="2" max="99" inputmode="numeric"></label></div>' + priceNote +
        '<div class="roster-add-actions"><button type="button" class="big primary" data-act="roster-register" data-event="' + esc(row.id) + '" data-kind="guest">Add guest</button>' +
        '<button type="button" class="big" data-act="roster-mode" data-mode="">Cancel</button></div></div>';
    } else {
      form = '<div class="roster-add-buttons">' +
        '<button type="button" class="big" data-act="roster-mode" data-mode="member">+ Add member</button>' +
        '<button type="button" class="big" data-act="roster-mode" data-mode="guest">+ Add walk-in guest</button></div>';
    }

    // A tournament needs the events of each person, so they are added above, in tournament-desk.js.
    if (live && row.tournamentOn && tournamentDesk() && tournamentDesk().mine(row)) form = '';

    return summary +
      (live && window.CrmEventMessages ? window.CrmEventMessages.barHtml(eventMessagesCtx(), liveDesk() && !!(ui.eventRosterLive && ui.eventRosterLive[row.id] || {}).canMessage, 'events', row.id, active.length + waits.length) : '') +
      transferDialog(row) +
      (activeItems ? '<ul class="roster-list">' + activeItems + '</ul>' : '<p class="quiet">No one on the roster yet.</p>') +
      cancelledBlock +
      form;
  }

  /** Email and Text on a roster (event-messages.js). The server says when it is on. */
  function eventMessagesCtx() {
    return {
      ui: ui, esc: esc, api: uiLib.api, render: render, toast: toast, can: can, when: histWhen, templates: previewRows('templates'), tools: composeToolsHtml,
      openChat: center() ? function (el) { if (!mayLeaveEvent()) return; closeEvent(); openMessagesHub('family'); center().handle('mc-open', el, centerCtx()); } : null,
    };
  }

  /** The student box on an event. It asks the server, so a school with 400 students has all 400. */
  function rosterFind(eventId) {
    if (!ui.rosterFind || ui.rosterFind.event !== eventId) ui.rosterFind = { event: eventId, q: '', all: false, hits: null, state: '', seq: 0, pick: null };
    return ui.rosterFind;
  }

  function rosterFindHtml(row, list) {
    var find = rosterFind(row.id);
    var school = row.allSchools ? '' : row.locationId || '';
    if (find.pick) {
      return '<div class="roster-picked"><span><strong>' + esc(find.pick.name) + '</strong><span class="meta">' + esc(find.pick.about) + '</span></span>' +
        '<button type="button" class="textbtn" data-act="roster-unpick" data-event="' + esc(row.id) + '">Change</button></div>';
    }
    var hits = (find.hits || []).map(function (hit) {
      var on = list.some(function (a) { return a.memberId === hit.id && a.status !== 'cancelled'; });
      var about = [hit.rank, uiLib.school(hit.locationId).name, hit.parent ? 'Parent ' + hit.parent : ''].filter(Boolean).join(' · ') + statusBit(hit.status);
      return '<button type="button" class="rowbtn roster-hit" data-act="roster-pick" data-event="' + esc(row.id) + '" data-id="' + esc(hit.id) + '" data-name="' + esc(hit.name) + '" data-about="' + esc(about) + '"' + (on ? ' disabled' : '') + '>' +
        '<span><strong>' + esc(hit.name) + '</strong><span class="meta">' + esc(on ? 'Already on the roster' : about) + '</span></span></button>';
    }).join('');
    var wide = find.all || (currentScope() || 'all') === 'all';
    var place = school && !wide ? ' at ' + uiLib.school(school).name : '';
    var more = !find.all && (!wide || sideNow() !== 'both');
    var several = !ui.allowedSchools || ui.allowedSchools.length > 1;
    return '<label for="roster-q">Student' + esc(place) + '</label><input id="roster-q" type="search" data-event="' + esc(row.id) + '" autocomplete="off" placeholder="Name, parent or phone number" value="' + esc(find.q) + '">' +
      (find.state === 'loading' && !hits ? '<p class="quiet" role="status">Looking…</p>' : '') +
      (find.state === 'error' ? tryAgainHtml('The search did not load.', 'roster-find') : '') +
      (find.state === 'ready' && !hits ? '<p class="quiet">No student matches' + esc(place) + '.</p>' : '') +
      (hits ? '<div class="stack roster-hits">' + hits + '</div>' : '') +
      (find.more ? '<p class="quiet">The first ' + find.hits.length + '. Type more of the name.</p>' : '') +
      (school && several && find.q.trim().length > 1 && more ? '<button type="button" class="textbtn" data-act="roster-everywhere" data-event="' + esc(row.id) + '">Search all schools</button>' : '');
  }

  function pullRosterFind() {
    var find = ui.rosterFind;
    if (!find) return;
    var row = catalogEvents().filter(function (item) { return item.id === find.event; })[0] || {};
    var seq = find.seq += 1;
    // All Schools at the top means every school here too, with the event's own school first.
    var wide = find.all || (currentScope() || 'all') === 'all';
    if (find.q.trim().length < 2) { find.hits = null; find.state = ''; keepTyping(); return; }
    // Drawn again when the answer comes, not on every letter.
    if (!find.hits) { find.state = 'loading'; }
    uiLib.api('/v1/members/search?q=' + encodeURIComponent(find.q.trim()) + '&limit=25' + (row.locationId && !row.allSchools ? (wide ? '&near=' : '&locationId=') + encodeURIComponent(row.locationId) : '') + (wide && !find.all && sideNow() !== 'both' ? '&side=' + sideNow() : '')).then(function (res) {
      if (ui.rosterFind !== find || seq !== find.seq) return;
      var ok = res.ok && res.body && Array.isArray(res.body.members);
      find.state = ok ? 'ready' : 'error';
      find.hits = ok ? res.body.members : null;
      find.more = ok && (res.body.more == null ? res.body.members.length >= 10 : res.body.more === true);
      keepTyping();
    });
  }

  /** Draws again and puts the cursor back where the person is typing. */
  function keepTyping() {
    var box = document.activeElement;
    var id = box && box.id;
    var caret = -1;
    try { caret = box && typeof box.selectionStart === 'number' ? box.selectionStart : -1; } catch (err) { /* inputs without selection */ }
    ui.holdScroll = true;
    render();
    var again = id && document.getElementById(id);
    if (!again) return;
    again.focus();
    if (caret >= 0) try { again.setSelectionRange(caret, caret); } catch (err) { /* inputs without selection */ }
  }

  // What happened to the email about a sign-up, in the CRM's own answer.
  function signupEmailWords(mail) {
    if (!mail) return '';
    if (mail.status === 'sent') return (mail.to && mail.to.length ? ' An email went to ' + mail.to.join(' and ') + '.' : ' An email was sent.') +
      (mail.bounced ? ' ' + mail.bounced.join(' and ') + ' does not work. Ask the family for a new one.' : '');
    return {
      later: ' The email did not go out yet. The CRM tries again tomorrow morning.',
      no_email: ' There is no email on file, so no email was sent.',
      bounced: ' The email on file does not work, so no email was sent.',
      with_payment: ' The email goes out when you take the payment, or tomorrow morning.',
      only_with_payment: ' The email goes out when you take the payment.'
    }[mail.status] || '';
  }

  // Add a member or a walk-in guest to an event roster. Optimistic / demo-first; when
  // the event is persisted (live + uuid) it also POSTs the gated register endpoint.
  function registerAttendee(eventId, kind) {
    var row = catalogEvents().filter(function (i) { return i.id === eventId; })[0];
    if (!row) { render(); return; }
    var list = rosterAttendeesFor(row);
    var cap = Math.max(0, Number(row.capacity) || 0);
    var active = list.filter(function (a) { return a.status === 'registered'; }).length;
    // Live, the CRM counts the spots, including the ones held for a payment, and answers which it was.
    var live = isLiveUuid(eventId);
    var status = !live && cap && active >= cap ? 'waitlisted' : 'registered';
    var attendee, body;
    if (kind === 'guest') {
      var name = ((document.getElementById('roster-guest-name') || {}).value || '').trim().replace(/\s+/g, ' ');
      if (name.length < 2) { toast('bad', 'Add the guest name.'); return; }
      if (/@/.test(name) || /\d{3}[-.\s]?\d{3}/.test(name)) { toast('bad', 'Leave phone numbers and email addresses out of the name.'); return; }
      var email = ((document.getElementById('roster-guest-email') || {}).value || '').trim();
      var age = ((document.getElementById('roster-guest-age') || {}).value || '').trim();
      attendee = { rid: 'r' + Date.now() + Math.floor(Math.random() * 1000), kind: 'guest', name: name, memberId: null, status: status, priceCents: listPriceFor(row, 'guest') || 0 };
      body = { guest: { name: name, email: email || undefined, age: age || undefined }, waitlist: status === 'waitlisted' };
    } else {
      var sel = document.getElementById('roster-member');
      var picked = live ? rosterFind(eventId).pick : null;
      var mid = live ? (picked ? picked.id : '') : sel ? sel.value : '';
      if (!mid) { toast('bad', live ? 'Find the student first, then tap the name.' : 'Pick a member.'); return; }
      var m = roster().filter(function (x) { return x.id === mid; })[0];
      var mname = picked ? picked.name : m ? (m.first + ' ' + m.last) : 'Member';
      if (list.some(function (a) { return a.kind === 'member' && a.memberId === mid && a.status !== 'cancelled'; })) {
        toast('bad', mname + ' is already on this roster.');
        return;
      }
      attendee = { rid: 'r' + Date.now() + Math.floor(Math.random() * 1000), kind: 'member', name: mname, memberId: mid, status: status, priceCents: listPriceFor(row, 'member') || 0 };
      body = { memberId: mid, waitlist: status === 'waitlisted' };
    }
    var paid = attendee.priceCents > 0;
    function noteFor(saved) {
      return (saved === 'waitlisted' ? 'Added to the waitlist.' : 'Added to the roster.') +
        ' Nothing was charged.' + (paid && saved !== 'waitlisted' ? ' Use the Take button next to their name to take the payment.' : '');
    }
    if (live) {
      if (ui.rosterAdding) return;
      ui.rosterAdding = true;
      uiLib.api('/v1/events/' + encodeURIComponent(eventId) + '/register', { method: 'POST', body: body }).then(function (res) {
        ui.rosterAdding = false;
        var answer = res.body || {};
        if (res.offline) toast('bad', 'The CRM did not answer. Check the roster before you add ' + attendee.name + ' again.');
        else if (!res.ok) toast('bad', (answer.error && answer.error.message) || attendee.name + ' was not added. Try again.');
        else if (!answer.persisted) toast('bad', attendee.name + ' was not added. Event sign-ups are turned off in the CRM.');
        else {
          ui.rosterAdd = '';
          ui.rosterFind = null;
          toast('ok', noteFor(answer.draft && answer.draft.status) + signupEmailWords(answer.confirmation));
        }
        loadLiveEventRoster(eventId);
      });
      return;
    }
    list.push(attendee);
    ui.rosterAdd = '';
    save();
    toast('ok', noteFor(status));
  }

  function openMove(eventId, rid) {
    ui.rosterMoveEvent = eventId;
    ui.rosterMoveRid = rid;
    ui.rosterMoveTargets = null;
    var row = catalogEvents().filter(function (item) { return item.id === eventId; })[0];
    var targets = row ? transferTargets(row) : [];
    ui.rosterMoveTarget = targets[0] ? targets[0].id : '';
    render();
    if (!isLiveUuid(rid)) return;
    uiLib.api('/v1/events/registrations/' + encodeURIComponent(rid) + '/targets').then(function (res) {
      if (ui.rosterMoveRid !== rid || !res.ok || !res.body || !res.body.targets) return;
      ui.rosterMoveTargets = res.body.targets;
      if (!res.body.targets.some(function (t) { return t.id === ui.rosterMoveTarget; })) {
        ui.rosterMoveTarget = res.body.targets[0] ? res.body.targets[0].id : '';
      }
      render();
    });
  }

  function closeMove() {
    ui.rosterMoveEvent = '';
    ui.rosterMoveRid = '';
    ui.rosterMoveTarget = '';
    ui.rosterMoveTargets = null;
  }

  function applyLocalMove(sourceId, rid, target, note, nextStatus) {
    store.eventRoster = store.eventRoster || {};
    var sourceRow = catalogEvents().filter(function (item) { return item.id === sourceId; })[0];
    if (!sourceRow) return false;
    var source = rosterAttendeesFor(sourceRow);
    var idx = -1;
    source.forEach(function (a, i) { if (a.rid === rid) idx = i; });
    if (idx < 0) return false;
    var attendee = source.splice(idx, 1)[0];
    attendee.status = nextStatus;
    attendee.priceNote = note || '';
    var targetRow = catalogEvents().filter(function (item) { return item.id === target.id; })[0];
    var dest = targetRow ? rosterAttendeesFor(targetRow) : (store.eventRoster[target.id] || (store.eventRoster[target.id] = []));
    dest.push(attendee);
    save();
    return true;
  }

  function confirmMove(eventId, rid) {
    var row = catalogEvents().filter(function (item) { return item.id === eventId; })[0];
    if (!row) { closeMove(); render(); return; }
    var list = rosterAttendeesFor(row);
    var attendee = list.filter(function (a) { return a.rid === rid && a.status !== 'cancelled'; })[0];
    if (!attendee) { closeMove(); render(); return; }
    var sel = document.getElementById('roster-move-target');
    var targetId = (sel && sel.value) || ui.rosterMoveTarget;
    var target = transferTargets(row).filter(function (t) { return t.id === targetId; })[0];
    if (!target) { toast('bad', 'Pick an event.'); return; }
    if (target.id === eventId) { toast('bad', 'Pick a different event.'); return; }
    var targetList = (store.eventRoster && store.eventRoster[target.id]) || [];
    var duplicate = targetList.some(function (a) {
      if (a.status === 'cancelled') return false;
      if (attendee.memberId && a.memberId) return a.memberId === attendee.memberId;
      if (attendee.kind === 'guest' && a.kind === 'guest') return a.name === attendee.name;
      return false;
    });
    if (duplicate) { toast('bad', attendee.name + ' is already registered for that event.'); return; }
    var delta = listPriceFor(target, attendee.kind) - listPriceFor(row, attendee.kind);
    var note = '';
    if (delta) {
      var abs = uiLib.money(Math.abs(delta));
      note = 'List price is ' + abs + (delta > 0 ? ' higher' : ' lower') + ' on ' + target.title + ' than on ' + row.title + '. Nothing was charged or refunded. Staff handle the difference.';
    }
    if (target.full) note = (note ? note + ' ' : '') + 'Staff confirmed this move onto a full event.';
    var nextStatus = attendee.status === 'waitlisted' && !target.full ? 'registered' : attendee.status;
    var movedNote = 'Moved to ' + target.title + '. ' + priceDeltaText(delta);
    function finish(saved, mail) {
      applyLocalMove(eventId, rid, target, note, nextStatus);
      closeMove();
      toast('ok', saved ? 'Moved in the CRM. Nothing was charged or refunded.' + signupEmailWords(mail) : movedNote);
      render();
    }
    if (isLiveUuid(eventId) && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(rid))) {
      uiLib.api('/v1/events/registrations/' + encodeURIComponent(rid) + '/move', {
        method: 'POST',
        body: { targetEventId: target.id, override: target.full === true },
      }).then(function (res) {
        if (!res.ok) {
          var message = res.body && res.body.error && res.body.error.message;
          toast('bad', message || 'That transfer was not saved. Nothing was charged or refunded.');
          render();
          return;
        }
        if (res.body && res.body.priceNote) note = res.body.priceNote;
        if (res.body && res.body.status) nextStatus = res.body.status;
        finish(!!(res.body && res.body.persisted), res.body && res.body.confirmation);
        loadLiveEventRoster(eventId);
        if (target && target.id) loadLiveEventRoster(target.id);
      });
      return;
    }
    finish(false);
  }

  function eventCancelCtx() {
    return Object.assign(moneyCtx(), { rosterChanged: loadLiveEventRoster, wentBack: wentBackParts, eventOpen: function (id) { return ui.eventFocus === id; } });
  }

  function cancelAttendee(eventId, rid) {
    store.eventRoster = store.eventRoster || {};
    var list = store.eventRoster[eventId] || [];
    var a = list.filter(function (x) { return x.rid === rid; })[0];
    if (!a) { render(); return; }
    var note = 'Removed from the roster. Nothing was charged.';
    if (isLiveUuid(eventId) && rosterLiveUuid(rid)) { window.CrmEventCancel.open(eventCancelCtx(), { eventId: eventId, rid: rid, name: a.name }); return; }
    a.status = 'cancelled';
    save();
    toast('ok', note);
  }

  function eventDetailSheet() {
    if (!ui.eventFocus) return '';
    var row = catalogEvents().filter(function (item) { return item.id === ui.eventFocus; })[0];
    if (!row) return '';
    var url = window.CrmEventsLive.link(row).url;
    var qr = '';
    try {
      qr = url && window.CrmQr && window.CrmQr.svgUrl ? window.CrmQr.svgUrl(url, row.title) : '';
    } catch (err) { qr = ''; }
    var place = uiLib.school(row.locationId);
    return '<div class="sheet event-sheet"><button type="button" class="sheet-back" data-act="event-close" aria-label="Close"></button>' +
      '<div class="panel" id="event-detail" role="dialog" aria-label="' + esc(row.title) + '">' +
      rules.eventBannerMedia(row, esc, function (id) { return uiLib.school(id).name; }) +
      '<h2>' + esc(row.title) + '</h2>' +
      '<p>' + esc(rules.prettyDate(row.date) + (row.endDate && row.endDate !== row.date ? ' – ' + rules.prettyDate(row.endDate) : '') + ' · ' + rules.prettyTime(row.time)) + '</p>' +
      '<p class="meta">' + esc(place.name) + ' · ' + esc(rosterPrice(row)) + '</p>' +
      (liveEventsOn() && !row.published && !canPublish() ? '<p class="quiet">This is a draft. A school lead or an admin publishes it.</p>' : '') +
      priceNoteFor(row) + (url ? '<p class="share-link">' + esc(url).replace(/-/g, '-<wbr>') + '</p>' : '') + window.CrmEventsLive.linkNote(row, esc) + window.CrmEventsLive.copyButton(row, esc, true) +
      (qr ? '<div class="event-qr">' + qr + '</div>' : '') +
      (tournamentDesk() ? tournamentDesk().html(row, tournamentCtx(row)) : '') +
      '<h3>' + (row.tournamentOn && tournamentDesk() && tournamentDesk().mine(row) ? 'Payments and cancellations' : 'Registrations') + '</h3>' + eventRoster(row) +
      (liveEventsOn() && rosterLoadState(row.id).status === 'ready' ? window.CrmEventsLive.resultsHtml(row, rosterAttendeesFor(row), eventLiveCtx()) : '') +
      eventEditor() +
      '</div></div>';
  }

  // One hue per location so the events calendar reads at a glance. '' = All/company-wide.
  var EVENT_LOC_COLORS = {
    waunakee: '#2563eb', eastmad: '#7c3aed', verona: '#0d9488',
    deforest: '#d97706', goninjaW: '#dc2626', goninjaV: '#db2777', '': '#64748b',
  };

  function eventLocColor(locationId) {
    return EVENT_LOC_COLORS[locationId || ''] || EVENT_LOC_COLORS[''];
  }

  function eventLocLabel(locationId) {
    if (!locationId) return 'All schools';
    return uiLib.school(locationId).name || locationId;
  }

  function eventMonthKey() {
    return ui.eventCalMonth || String(store.today).slice(0, 7);
  }

  function shiftEventMonth(delta) {
    var key = eventMonthKey();
    var y = Number(key.slice(0, 4));
    var m = Number(key.slice(5, 7)) - 1 + delta;
    var d = new Date(Date.UTC(y, m, 1));
    ui.eventCalMonth = d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0');
  }

  function eventsByDay() {
    var map = {};
    listedEvents().forEach(function (row) {
      var start = row.date;
      var end = row.endDate && row.endDate > start ? row.endDate : start;
      var cursor = start;
      var guard = 0;
      while (cursor <= end && guard < 400) {
        (map[cursor] = map[cursor] || []).push(row);
        cursor = rules.addDays(cursor, 1);
        guard++;
      }
    });
    return map;
  }

  function eventsCalendar() {
    var key = eventMonthKey();
    var cells = rules.monthCells(key + '-01');
    var byDay = eventsByDay();
    var monthLabel = new Date(Date.UTC(Number(key.slice(0, 4)), Number(key.slice(5, 7)) - 1, 1))
      .toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
    var seenLoc = {};
    var grid = cells.map(function (cell) {
      if (!cell.inMonth) return '<span class="ev-cell empty"></span>';
      var items = (byDay[cell.iso] || []);
      var dots = items.slice(0, 4).map(function (row) {
        seenLoc[row.locationId || ''] = true;
        return '<button type="button" class="ev-dot" data-act="' + (can('events') ? 'event-edit' : 'event-jump') + '" data-id="' + esc(row.id) + '" style="--ev:' + eventLocColor(row.locationId) + '" title="' + esc(row.title + ' · ' + eventLocLabel(row.locationId)) + '"><i></i><span>' + esc(row.title) + '</span></button>';
      }).join('');
      var more = items.length > 4 ? '<span class="ev-more">+' + (items.length - 4) + '</span>' : '';
      var today = cell.iso === store.today ? ' today' : '';
      return '<div class="ev-cell' + (items.length ? ' has' : '') + today + '"><b>' + cell.day + '</b>' + dots + more + '</div>';
    }).join('');
    var legend = Object.keys(seenLoc).map(function (id) {
      return '<span class="ev-legend-item"><i style="--ev:' + eventLocColor(id) + '"></i>' + esc(eventLocLabel(id)) + '</span>';
    }).join('');
    return '<div class="event-cal-wrap"><div class="event-cal-head">' +
      '<button type="button" class="textbtn" data-act="event-cal-prev" aria-label="Previous month">‹</button>' +
      '<strong>' + esc(monthLabel) + '</strong>' +
      '<button type="button" class="textbtn" data-act="event-cal-next" aria-label="Next month">›</button></div>' +
      '<div class="cal ev-cal">' + ['S', 'M', 'T', 'W', 'T', 'F', 'S'].map(function (d) { return '<div class="dow">' + d + '</div>'; }).join('') + grid + '</div>' +
      (legend ? '<div class="ev-legend">' + legend + '</div>' : '<p class="meta">No events this month in this filter.</p>') +
      '</div>';
  }

  // Capacity + registration summary row for the Events dashboard.
  function eventManageRow(row) {
    var place = row.locationId ? (uiLib.school(row.locationId).name || row.locationId) : 'All schools';
    var when = rules.prettyDate(row.date) + (row.endDate && row.endDate !== row.date ? ' – ' + rules.prettyDate(row.endDate) : '') + ' · ' + rules.prettyTime(row.time);
    var reg = Math.max(0, Number(row.registered) || 0);
    var cap = Math.max(0, Number(row.capacity) || 0);
    var wait = Math.max(0, Number(row.waitlist) || 0);
    var pct = cap ? Math.min(100, Math.round((reg / cap) * 100)) : 0;
    var full = cap && reg >= cap;
    var capText = rules.eventRoomText(cap, cap - reg) + (full && wait ? ' · ' + wait + ' waitlisted' : '');
    var memberCents = listPriceFor(row, 'member') || 0;
    var guestCents = listPriceFor(row, 'guest') || 0;
    var priceBits = [];
    if (row.tournamentOn) priceBits.push('Tournament prices');
    else if (memberCents) priceBits.push('Members ' + uiLib.money(memberCents));
    if (guestCents && !row.tournamentOn) priceBits.push('Guests ' + uiLib.money(guestCents));
    var priceLine = priceBits.length ? '<div class="meta ev-manage-price">' + esc(priceBits.join(' · ')) + '</div>' : '';
    var pill = rules.isCrossBrandLvlupOffer(row) ? '<span class="badge portal">' + (sideNow() === 'goninja' ? 'LVLUP families see it too' : 'LVLUP portal') + '</span>' : '';
    var featured = row.featured ? '<span class="badge portal">Featured</span>' : '';
    var soldOut = full ? '<span class="badge bad">Sold Out</span>' : '';
    var hidden = row.hiddenFromStudents ? '<span class="badge">Hidden</span>' : '';
    var openAll = row.allSchools === true || row.all_schools === true || !row.locationId;
    // The server sends this side only its own events, also one that names no location.
    var ninja = sideNow() === 'goninja' || String(row.locationId || '').indexOf('goninja') === 0 || row.brand === 'goninja';
    var scopeBadge = openAll
      ? '<span class="badge">' + (ninja ? 'All Go Ninja schools' : 'All LVLUP schools') + '</span>'
      : '<span class="badge">' + esc(place) + ' only</span>';
    var rankPills = window.CrmRankEvents ? window.CrmRankEvents.eventBadges(row, esc) : '';
    return '<article class="card ev-manage ' + (ninja ? 'goninja' : 'lvlup') + (full ? ' is-full' : '') + '">' +
      '<span class="ev-swatch" style="--ev:' + eventLocColor(row.locationId) + '" aria-hidden="true"></span>' +
      '<div class="ev-manage-top"><div class="ev-manage-head">' +
      '<div class="event-pills"><span class="badge">' + esc(row.type) + '</span>' + (liveEventsOn() ? window.CrmEventsLive.badge(row) : '') + scopeBadge + pill + featured + soldOut + hidden + rankPills + '</div>' +
      '<h3>' + esc(row.title) + '</h3><div class="meta">' + esc(when) + '</div><div class="meta">' + esc(place) + '</div>' + priceLine + '</div>' +
      '<div class="ev-cap"><div class="ev-cap-num"><strong>' + reg + '</strong><span>' + (cap ? '/ ' + cap : 'booked') + '</span></div>' +
      '<div class="meta">' + esc(capText) + '</div></div></div>' +
      '<div class="ev-cap-bar" aria-hidden="true"><i style="width:' + pct + '%"></i></div>' +
      '<div class="event-actions"><button type="button" class="big primary" data-act="event-jump" data-id="' + esc(row.id) + '">Manage &amp; roster</button>' +
      (liveEventsOn() && canPublish() ? window.CrmEventsLive.publishButton(row, store.today, esc) : '') +
      (can('events') ? '<button type="button" class="big" data-act="event-edit" data-id="' + esc(row.id) + '">Edit</button>' : '') +
      window.CrmEventsLive.copyButton(row, esc) + '</div>' + priceNoteFor(row) + window.CrmEventsLive.linkNote(row, esc) + '</article>';
  }

  function samplePrivateLessonInstructors() {
    return [
      { id: 'sample-maya', slug: 'maya-moh', displayName: 'Maya Moh', title: 'Instructor', bio: '', photoUrl: null, locationIds: ['waunakee'], defaultPriceCents: 3000, defaultDurationMin: 30, sortOrder: 10, active: true, upcomingSlotCount: 0 },
      { id: 'sample-chase', slug: 'chase-moh', displayName: 'Chase Moh', title: 'Instructor', bio: '', photoUrl: null, locationIds: ['waunakee'], defaultPriceCents: 2000, defaultDurationMin: 30, sortOrder: 20, active: true, upcomingSlotCount: 0 },
      { id: 'sample-cable', slug: 'carsten-cable', displayName: 'Carsten Cable', title: 'Instructor', bio: '', photoUrl: null, locationIds: ['waunakee'], defaultPriceCents: 2500, defaultDurationMin: 30, sortOrder: 30, active: true, upcomingSlotCount: 0 },
      { id: 'sample-tarik', slug: 'tarik-murrell', displayName: 'Tarik Murrell', title: 'Instructor', bio: '', photoUrl: null, locationIds: ['waunakee'], defaultPriceCents: 10000, defaultDurationMin: 60, sortOrder: 40, active: true, upcomingSlotCount: 0 },
      { id: 'sample-ash', slug: 'ash-mouille', displayName: 'Ash Mouille', title: 'Instructor', bio: '', photoUrl: null, locationIds: ['waunakee', 'eastmad'], defaultPriceCents: 3500, defaultDurationMin: 30, sortOrder: 50, active: true, upcomingSlotCount: 0 },
      { id: 'sample-griffin', slug: 'griffin-phelps', displayName: 'Griffin Phelps', title: 'Instructor', bio: '', photoUrl: null, locationIds: ['waunakee'], defaultPriceCents: 3500, defaultDurationMin: 30, sortOrder: 60, active: true, upcomingSlotCount: 0 }
    ];
  }

  function privateLessonInstructors() {
    if (ui.privateLessonInstructors && ui.privateLessonInstructors.length) return ui.privateLessonInstructors;
    if (liveDesk()) return ui.privateLessonInstructors || [];
    return samplePrivateLessonInstructors();
  }

  function privateLessonSlots() {
    return ui.privateLessonSlots || [];
  }

  function instructorMonogram(name) {
    var parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return 'PL';
    return ((parts[0][0] || '') + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase();
  }

  function moneyLabel(cents) {
    if (cents == null || cents === '') return 'Rate not set';
    var n = Number(cents);
    if (!isFinite(n)) return 'Rate not set';
    return '$' + (n / 100).toFixed(n % 100 === 0 ? 0 : 2);
  }

  function studioNames(ids) {
    return (ids || []).map(function (id) {
      var school = uiLib.school(id);
      return (school && school.name) || id;
    }).join(', ') || 'No studio yet';
  }

  function pullPrivateLessons() {
    if (!liveSignedIn() && liveDesk()) return;
    if (!liveDesk() && uiLib.dataMode() !== 'live') return;
    ui.privateLessonsAsked = true;
    ui.privateLessonsError = '';
    function failed(res) {
      if (!liveDesk()) return;
      ui.privateLessonsError = res.offline
        ? 'Private lessons could not be loaded. The CRM did not answer.'
        : 'Private lessons could not be loaded.';
      render();
    }
    uiLib.api('/v1/private-lessons/instructors').then(function (res) {
      if (res.ok && res.body && res.body.instructors) {
        ui.privateLessonInstructors = res.body.instructors;
        render();
      } else failed(res);
    });
    uiLib.api('/v1/private-lessons/slots').then(function (res) {
      if (res.ok && res.body && res.body.slots) {
        ui.privateLessonSlots = res.body.slots;
        render();
      } else failed(res);
    });
    // Mobile numbers are in here. A login that may not see them gets a no, and the page shows nothing about it.
    uiLib.api('/v1/private-lessons/alerts').then(function (res) {
      ui.lessonAlerts = res.ok && res.body && res.body.instructors ? res.body : null;
      if (!ui.lessonAlerts) return;
      if (ui.privateLessonEditor && document.getElementById('pl-name')) readPrivateLessonForm();
      if (ui.privateLessonEditor && !ui.lessonAlertForm) openLessonAlertForm();
      render();
    });
  }

  function lessonAlertFor(id) {
    return ((ui.lessonAlerts && ui.lessonAlerts.instructors) || []).filter(function (row) { return row.id === id; })[0] || null;
  }

  /** Null hides it: an instructor at a school that is not on this login. */
  function openLessonAlertForm() {
    var row = ui.privateLessonEditor === 'new' ? {} : lessonAlertFor(ui.privateLessonEditor);
    ui.lessonAlertForm = ui.lessonAlerts && row ? { byEmail: row.byEmail === true, byText: row.byText === true, staffUserId: row.staffUserId || '', mobile: phoneShown(row.mobile) } : null;
    ui.lessonAlertWas = JSON.stringify(ui.lessonAlertForm);
  }

  function phoneShown(value) {
    var digits = String(value || '').replace(/\D/g, '').slice(-10);
    return digits.length === 10 ? '(' + digits.slice(0, 3) + ') ' + digits.slice(3, 6) + '-' + digits.slice(6) : '';
  }

  function lessonAlertFields() {
    var form = ui.lessonAlertForm;
    if (!form) return '';
    var row = lessonAlertFor(ui.privateLessonEditor) || {};
    var known = false;
    var options = ui.lessonAlerts.logins.map(function (one) {
      if (one.id === form.staffUserId) known = true;
      return '<option value="' + esc(one.id) + '"' + (one.id === form.staffUserId ? ' selected' : '') + '>' + esc(one.name === one.email ? one.email : one.name + ', ' + one.email) + '</option>';
    }).join('');
    if (form.staffUserId && !known) options += '<option value="' + esc(form.staffUserId) + '" selected>' + esc(row.loginEmail || 'Another login') + '</option>';
    return '<fieldset class="pl-alerts"><legend>Tell this instructor by</legend>' +
      '<div class="pl-ways"><label class="pl-check"><input id="pl-by-email" type="checkbox" data-act="pl-way"' + (form.byEmail ? ' checked' : '') + '> Email</label>' +
      '<label class="pl-check"><input id="pl-by-text" type="checkbox" data-act="pl-way"' + (form.byText ? ' checked' : '') + '> Text</label></div>' +
      (form.byEmail || form.byText ? '' : '<p class="pl-warn">Not set. Nobody will be told.</p>') +
      '<label>Staff login, for the email<select id="pl-login"><option value="">Choose a login</option>' + options + '</select></label>' +
      '<label>Mobile number, for the text<input id="pl-mobile" type="tel" inputmode="tel" maxlength="24" autocomplete="off" placeholder="10 digits, with the area code" value="' + esc(form.mobile) + '"></label>' +
      (row.problems || []).map(function (text) { return '<p class="pl-warn">' + esc(text) + '</p>'; }).join('') +
      '<p class="meta">They hear about new, moved, and canceled lessons, and get a reminder the evening before. No texts from 9 PM to 8 AM. Families never see this number or email.' +
      (ui.lessonAlerts.on ? '' : ' These messages are off now.') + (row.last ? '<br>Last message: ' + esc(row.last) + '.' : '') + '</p></fieldset>';
  }

  function readLessonAlertForm() {
    if (!ui.lessonAlertForm || !document.getElementById('pl-by-email')) return;
    ui.lessonAlertForm = {
      byEmail: !!document.getElementById('pl-by-email').checked, byText: !!document.getElementById('pl-by-text').checked,
      staffUserId: document.getElementById('pl-login').value || '', mobile: String(document.getElementById('pl-mobile').value || '').trim()
    };
  }

  /** Said before anything is saved, so half of the window is never saved. */
  function lessonAlertProblem() {
    var form = ui.lessonAlertForm;
    if (!form) return '';
    var digits = form.mobile.replace(/\D/g, '');
    if (form.mobile && !/^1?[2-9]\d{9}$/.test(digits)) return 'Enter a US mobile number with 10 digits.';
    if (form.byText && !form.mobile) return 'Add a mobile number to send texts.';
    return form.byEmail && !form.staffUserId ? 'Choose the staff login to send emails.' : '';
  }

  /** What an instructor card says about it. */
  function lessonAlertLine(row) {
    var mine = lessonAlertFor(row.id);
    if (!mine) return '';
    var by = mine.reachedBy || [];
    if (by.length && !mine.problems.length) return '<div class="meta">Told by ' + esc(by.join(' and ')) + '</div>';
    return '<div class="pl-warn">' + esc(by.length ? 'Told by ' + by.join(' and ') + ' only. ' + mine.problems[0] : mine.problems[0] || 'Not set. Nobody will be told.') + '</div>';
  }

  function lessonAlertBar() {
    var all = ui.lessonAlerts;
    if (!all) return '';
    var missing = all.instructors.filter(function (row) { return row.bookedLessons && !(row.reachedBy || []).length; }).map(function (row) {
      return (privateLessonInstructors().filter(function (one) { return one.id === row.id; })[0] || {}).displayName;
    }).filter(Boolean);
    var notes = [
      missing.length ? missing.join(', ') + (missing.length === 1 ? ' has booked lessons but is not set. Nobody will be told.' : ' have booked lessons but are not set. Nobody will be told.') : '',
      all.noInstructor ? (all.noInstructor === 1 ? 'One booked lesson has' : all.noInstructor + ' booked lessons have') + ' no instructor the CRM knows, so nobody is told about ' + (all.noInstructor === 1 ? 'it.' : 'them.') : '',
      all.on && !all.emailOn ? 'Email is off in the CRM, so no email goes out.' : '',
      all.on && !all.textOn ? 'Texting is off in the CRM, so no text goes out.' : ''
    ].filter(Boolean);
    return '<section class="pl-bar"><div><strong>Messages to instructors: ' + (all.on ? 'on' : 'off') + '</strong>' +
      '<p class="meta">' + (all.on ? 'Each instructor is told about new, moved, and canceled lessons, and gets a reminder the evening before.' : 'Nobody is told about new, moved, or canceled lessons.' + (all.canSwitch ? '' : ' An owner can turn this on.')) + '</p>' +
      notes.map(function (text) { return '<p class="pl-warn">' + esc(text) + '</p>'; }).join('') + '</div>' +
      (all.canSwitch ? '<button type="button" class="big" data-act="pl-alerts-switch"' + (ui.lessonAlertBusy ? ' disabled' : '') + '>' + (all.on ? 'Turn off' : 'Turn on') + '</button>' : '') + '</section>';
  }

  function switchLessonAlerts() {
    var on = !(ui.lessonAlerts && ui.lessonAlerts.on);
    if (ui.lessonAlertBusy || !window.confirm(on
      ? 'Turn on messages to instructors? They hear about every change from now on. Nothing is sent about lessons that are already booked, except the reminder the evening before.'
      : 'Turn off messages to instructors? Messages that are waiting will not go out.')) return;
    ui.lessonAlertBusy = true;
    render();
    uiLib.api('/v1/private-lessons/alerts', { method: 'PUT', body: { on: on } }).then(function (res) {
      ui.lessonAlertBusy = false;
      if (res.ok && res.body) { ui.lessonAlerts = res.body; toast('ok', on ? 'Messages to instructors are on.' : 'Messages to instructors are off.'); }
      else toast('bad', (res.body && res.body.error && res.body.error.message) || 'That did not save. Try again.');
    });
  }

  function openPrivateLessonEditor(id) {
    ui.privateLessonEditor = id || 'new';
    var row = id && id !== 'new' ? privateLessonInstructors().filter(function (item) { return item.id === id; })[0] : null;
    ui.privateLessonName = row ? row.displayName : '';
    ui.privateLessonTitle = row && row.title ? row.title : '';
    ui.privateLessonBio = row && row.bio ? row.bio : '';
    ui.privateLessonPhoto = row && row.photoUrl ? row.photoUrl : '';
    ui.privateLessonLocations = row && row.locationIds && row.locationIds.length ? row.locationIds.slice() : [schoolId() === 'all' ? 'waunakee' : schoolId()];
    ui.privateLessonPrice = row && row.defaultPriceCents != null ? String(row.defaultPriceCents / 100) : '';
    ui.privateLessonDuration = row && row.defaultDurationMin ? String(row.defaultDurationMin) : '30';
    ui.privateLessonSort = row && row.sortOrder != null ? String(row.sortOrder) : '100';
    ui.privateLessonActive = !row || row.active !== false;
    openLessonAlertForm();
  }

  function privateLessonEditor() {
    if (!ui.privateLessonEditor) return '';
    var schools = previewSchools();
    var locChecks = schools.map(function (school) {
      var on = (ui.privateLessonLocations || []).indexOf(school.id) >= 0;
      return '<label class="pl-check"><input type="checkbox" data-pl-loc="' + esc(school.id) + '"' + (on ? ' checked' : '') + '> ' + esc(school.name) + '</label>';
    }).join('');
    return '<div class="sheet pl-sheet"><button type="button" class="sheet-back" data-act="pl-cancel" aria-label="Close"></button>' +
      '<div class="panel" role="dialog" aria-label="Instructor">' +
      '<h2>' + (ui.privateLessonEditor === 'new' ? 'Add instructor' : 'Edit instructor') + '</h2>' +
      '<label>Name<input id="pl-name" maxlength="80" value="' + esc(ui.privateLessonName) + '"></label>' +
      '<label>Title<input id="pl-title" maxlength="80" value="' + esc(ui.privateLessonTitle) + '"></label>' +
      '<label>Bio<textarea id="pl-bio" maxlength="2000" rows="3">' + esc(ui.privateLessonBio) + '</textarea></label>' +
      '<label>Photo URL<input id="pl-photo" maxlength="500" value="' + esc(ui.privateLessonPhoto) + '" placeholder="https:// or /images/"></label>' +
      '<p class="pl-locs-label">Studios</p><div class="pl-locs">' + locChecks + '</div>' +
      '<label>Rate ($)<input id="pl-price" inputmode="decimal" value="' + esc(ui.privateLessonPrice) + '"></label>' +
      '<label>Duration (minutes)<input id="pl-duration" inputmode="numeric" value="' + esc(ui.privateLessonDuration) + '"></label>' +
      '<label>Sort order<input id="pl-sort" inputmode="numeric" value="' + esc(ui.privateLessonSort) + '"></label>' +
      '<label class="pl-check"><input id="pl-active" type="checkbox"' + (ui.privateLessonActive ? ' checked' : '') + '> Active</label>' + lessonAlertFields() +
      '<div class="event-actions"><button type="button" class="big primary" data-act="pl-save">Save instructor</button>' +
      '<button type="button" class="big" data-act="pl-cancel">Cancel</button></div></div></div>';
  }

  function readPrivateLessonForm() {
    ui.privateLessonName = ((document.getElementById('pl-name') || {}).value || '').trim();
    ui.privateLessonTitle = ((document.getElementById('pl-title') || {}).value || '').trim();
    ui.privateLessonBio = ((document.getElementById('pl-bio') || {}).value || '').trim();
    ui.privateLessonPhoto = ((document.getElementById('pl-photo') || {}).value || '').trim();
    ui.privateLessonPrice = ((document.getElementById('pl-price') || {}).value || '').trim();
    ui.privateLessonDuration = ((document.getElementById('pl-duration') || {}).value || '').trim();
    ui.privateLessonSort = ((document.getElementById('pl-sort') || {}).value || '').trim();
    ui.privateLessonActive = !!((document.getElementById('pl-active') || {}).checked);
    var boxes = document.querySelectorAll('[data-pl-loc]');
    var locs = [];
    for (var i = 0; i < boxes.length; i++) {
      if (boxes[i].checked) locs.push(boxes[i].getAttribute('data-pl-loc'));
    }
    ui.privateLessonLocations = locs;
    readLessonAlertForm();
  }

  function savePrivateLessonInstructor() {
    readPrivateLessonForm();
    if (!ui.privateLessonName) { toast('bad', 'Add an instructor name.'); return; }
    if (lessonAlertProblem()) { toast('bad', lessonAlertProblem()); return; }
    var price = ui.privateLessonPrice === '' ? null : Math.round(Number(ui.privateLessonPrice) * 100);
    var body = {
      displayName: ui.privateLessonName,
      title: ui.privateLessonTitle || null,
      bio: ui.privateLessonBio || null,
      photoUrl: ui.privateLessonPhoto || null,
      locationIds: ui.privateLessonLocations,
      defaultPriceCents: price,
      defaultDurationMin: Number(ui.privateLessonDuration) || 30,
      sortOrder: Number(ui.privateLessonSort) || 100,
      active: ui.privateLessonActive
    };
    if (!liveDesk() && uiLib.dataMode() !== 'live') {
      toast('ok', 'Instructor saved on this preview. Nothing was charged.');
      ui.privateLessonEditor = '';
      render();
      return;
    }
    var creating = ui.privateLessonEditor === 'new';
    var path = creating ? '/v1/private-lessons/instructors' : ('/v1/private-lessons/instructors/' + encodeURIComponent(ui.privateLessonEditor));
    uiLib.api(path, { method: creating ? 'POST' : 'PATCH', body: body }).then(function (res) {
      if (res.ok) {
        var done = function () {
          ui.privateLessonEditor = '';
          toast('ok', creating ? 'Instructor added.' : 'Instructor saved.');
          pullPrivateLessons();
        };
        if (!ui.lessonAlertForm || JSON.stringify(ui.lessonAlertForm) === ui.lessonAlertWas) { done(); return; }
        // Saved now, so another try changes this one and does not add a second.
        ui.privateLessonEditor = res.body.instructor.id;
        uiLib.api('/v1/private-lessons/instructors/' + encodeURIComponent(res.body.instructor.id) + '/alerts', { method: 'PUT', body: ui.lessonAlertForm }).then(function (saved) {
          if (saved.ok) { done(); return; }
          toast('bad', 'The instructor was saved, but not how to tell them. ' + ((saved.body && saved.body.error && saved.body.error.message) || 'Try again.'));
        });
      } else {
        toast('bad', (res.body && res.body.error && res.body.error.message) || 'Could not save that instructor.');
      }
    });
  }

  function privateLessonCard(row) {
    var photo = row.photoUrl
      ? '<img class="pl-photo" src="' + esc(row.photoUrl) + '" alt="">'
      : '<span class="pl-mono" aria-hidden="true">' + esc(instructorMonogram(row.displayName)) + '</span>';
    var inactive = row.active === false ? '<span class="badge">Inactive</span>' : '';
    return '<article class="pl-card">' +
      '<div class="pl-banner">' + photo + '</div>' +
      '<div class="pl-card-body"><div class="event-pills">' + inactive + '</div>' +
      '<h3>' + esc(row.displayName) + '</h3>' +
      (row.title ? '<div class="meta">' + esc(row.title) + '</div>' : '') +
      '<div class="meta">' + esc(studioNames(row.locationIds)) + '</div>' +
      '<div class="meta">' + esc(moneyLabel(row.defaultPriceCents)) + ' · ' + esc(String(row.defaultDurationMin || 30)) + ' min</div>' +
      '<div class="meta">' + esc(String(row.upcomingSlotCount || 0)) + ' upcoming slot' + ((row.upcomingSlotCount || 0) === 1 ? '' : 's') + '</div>' + lessonAlertLine(row) +
      '<button type="button" class="big" data-act="pl-edit" data-id="' + esc(row.id) + '">Edit</button></div></article>';
  }

  function privateLessonSlotRow(slot) {
    var instructor = privateLessonInstructors().filter(function (row) { return row.id === slot.instructorId; })[0];
    var who = instructor ? instructor.displayName : 'Instructor';
    var when = (slot.startsOn || '') + (slot.startTime ? ' · ' + slot.startTime : '') + (slot.endTime ? '–' + slot.endTime : '');
    var host = slot.hostLocationId || slot.locationId || '';
    var reserved = slot.reserved ? '<span class="badge">Reserved</span>' : '';
    return '<article class="pl-slot"><div><strong>' + esc(slot.name || 'Private lesson') + '</strong>' +
      '<div class="meta">' + esc(who) + ' · ' + esc(when) + '</div>' +
      '<div class="meta">' + esc(studioNames(host ? [host] : [])) + ' · ' + esc(moneyLabel(slot.priceCents)) +
      ' · ' + esc(String(slot.spotsLeft == null ? 'Open' : slot.spotsLeft + ' left')) + '</div></div>' + reserved + '</article>';
  }

  function privateLessonsHome() {
    // Ask once. A failed load waits for Retry or a new sign-in, never for the next render.
    if (liveDesk() && liveSignedIn() && !ui.privateLessonsAsked) pullPrivateLessons();
    var loadError = liveDesk() ? ui.privateLessonsError : '';
    // Only the instructors who teach at the school that is chosen. One with no school yet shows everywhere, so it can be set.
    var instructors = privateLessonInstructors().filter(function (row) {
      var at = row.locationIds || [];
      return !at.length || at.some(inView);
    }).sort(function (a, b) {
      return (a.sortOrder || 100) - (b.sortOrder || 100) || String(a.displayName).localeCompare(String(b.displayName));
    });
    var filter = ui.privateLessonFilter || 'all';
    // A chip for an instructor of another school is not on the page, so its filter is dropped.
    if (filter !== 'all' && !instructors.some(function (row) { return row.id === filter; })) filter = 'all';
    var chips = [['all', 'All instructors']].concat(instructors.map(function (row) {
      return [row.id, row.displayName];
    })).map(function (row) {
      var on = filter === row[0];
      return '<button type="button" class="chip' + (on ? ' on' : '') + '" data-act="pl-filter" data-filter="' + esc(row[0]) + '"' + (on ? ' aria-pressed="true"' : '') + '>' + esc(row[1]) + '</button>';
    }).join('');
    var slots = privateLessonSlots().filter(function (slot) {
      if (filter !== 'all' && slot.instructorId !== filter) return false;
      var host = slot.hostLocationId || slot.locationId;
      return !host || inView(host);
    });
    var where = (store.schoolScope || 'all') === 'all' ? 'All Schools' : uiLib.school(store.schoolScope).name;
    return '<div class="pl-page"><div class="sched-head"><div class="sched-title"><h1>Private Lessons</h1>' +
      '<p class="lede">' + esc(where) + '. Instructors and upcoming lesson slots. These stay off the Events list.</p></div>' +
      '<button type="button" class="big primary sched-add" data-act="pl-new">+ Add instructor</button></div>' +
      (liveDesk() ? '' : uiLib.liveNote(ui.liveNote)) +
      (loadError ? deskLoadErrorHtml(loadError, 'retry-private-lessons') : '') + myLessonsPanel() + lessonAlertBar() +
      '<div class="pl-grid">' + (instructors.length ? instructors.map(privateLessonCard).join('') : loadError ? '' : '<p class="quiet">No instructors yet. Add the first private-lesson instructor.</p>') + '</div>' +
      '<h2 class="ev-sec">Upcoming slots <span class="ev-sec-n">' + slots.length + '</span></h2>' +
      '<div class="chips" aria-label="Instructor filter">' + chips + '</div>' +
      (slots.length ? '<div class="pl-slots">' + slots.map(privateLessonSlotRow).join('') + '</div>' : loadError ? '' : '<p class="quiet">No upcoming private-lesson slots.</p>') +
      privateLessonEditor() + '</div>';
  }

  function eventsHome() {
    var filters = sideNow() === 'goninja' ? [['all', 'All events']] : [['all', 'All events'], ['school', 'This school'], ['portal', 'Shown to LVLUP members'], ['goninja', 'Go Ninja']];
    if (liveEventsOn()) filters.push(['drafts', 'Drafts']);
    var chips = filters.map(function (row) {
      var on = ui.eventFilter === row[0];
      return '<button type="button" class="chip' + (on ? ' on' : '') + '" data-act="event-filter" data-filter="' + row[0] + '"' + (on ? ' aria-pressed="true"' : '') + '>' + esc(row[1]) + '</button>';
    }).join('');
    var today = store.today;
    function byEventWhen(a, b) {
      return String(a.date || '').localeCompare(String(b.date || ''))
        || String(a.time || '').localeCompare(String(b.time || ''))
        || String(a.title || '').localeCompare(String(b.title || ''));
    }
    var rows = listedEvents().slice().sort(byEventWhen);
    var upcoming = rows.filter(function (r) { return (r.endDate || r.date) >= today; }).sort(byEventWhen);
    var past = rows.filter(function (r) { return (r.endDate || r.date) < today; }).sort(byEventWhen);
    var editor = ui.eventFocus ? '' : eventEditor();
    var where = (store.schoolScope || 'all') === 'all' ? (sideNow() === 'goninja' ? 'Go Ninja Waunakee and Verona' : 'All Schools') : uiLib.school(store.schoolScope).name;
    var evScope = store.schoolScope || 'all';
    var isGoNinjaScope = sideNow() === 'goninja' || evScope === 'goninjaW' || evScope === 'goninjaV';
    function section(title, list, emptyText) {
      return '<h2 class="ev-sec">' + esc(title) + ' <span class="ev-sec-n">' + list.length + '</span></h2>' +
        (list.length ? '<div class="ev-manage-list">' + list.map(eventManageRow).join('') + '</div>' : '<p class="quiet">' + esc(emptyText) + '</p>');
    }
    var head = '<div class="sched-head"><div class="sched-title"><h1>Events</h1>' +
      '<p class="lede">' + esc(where) + (sideNow() === 'goninja' ? (gnCampsOn() ? '. Events for families. Camps, Parent Night Out and parties have their own pages.' : '. What families can read about an event. Who signed up for a camp or a Parent Night Out is still in GymDesk. Parties have their own page.') : '. Camps, tournaments, parties, belt tests, and nights out — managed here, separate from the class schedule.') + (liveEventsOn() ? ' Families see an event only after you publish it.' : '') + '</p></div>' +
      (can('events') ? '<button type="button" class="big primary sched-add" data-act="event-new">+ Create event</button>' : '') + '</div>';
    return '<div class="events-page">' + head + (liveDesk() ? '' : uiLib.liveNote(ui.liveNote)) +
      '<div class="event-tools"><div class="chips" aria-label="Event filter">' + chips + '</div></div>' +
      editor +
      section('Upcoming', upcoming, 'No upcoming events. Create one for a camp, a test, or a party.') +
      (past.length ? '<details class="ev-past"><summary>Past events <span class="ev-sec-n">' + past.length + '</span></summary>' +
        '<div class="ev-manage-list">' + past.map(eventManageRow).join('') + '</div></details>' : '') +
      '<details class="ev-calendar-wrap"><summary>Calendar view' + (isGoNinjaScope ? '' : ' &amp; testing cycles') + '</summary>' +
      eventsCalendar() +
      ((!isGoNinjaScope && window.CrmRankEvents) ? window.CrmRankEvents.cycleCardHtml(esc, store.today) : '') +
      '</details></div>';
  }

  function schedule() {
    // Live mode: load the calendar and the weekly classes once. The guard stops a
    // re-fetch on every render.
    if (liveDesk() && liveSignedIn() && !ui.sessionsLiveLoaded) {
      ui.sessionsLiveLoaded = true;
      if (!ui.sessionsWide) pullLiveSessions();
    }
    if (window.CrmScheduleLive && uiLib.dataMode() === 'live' && !ui.schedLiveLoaded) {
      ui.schedLiveLoaded = true;
      window.CrmScheduleLive.load(schedCtx());
      // Rank-events: load the real private-lesson credit setting into the card.
      uiLib.api('/v1/rank-events/private-lesson').then(function (res) {
        if (res && res.ok && res.body && res.body.classesPerLesson != null && !res.body.placeholder) {
          store.privateLessonClasses = String(res.body.classesPerLesson);
          save();
          render();
        }
      });
    }
    var viewChips = ['day', 'week', 'month'].map(function (view) {
      return '<button type="button" class="chip' + (ui.view === view ? ' on' : '') + '" data-act="view" data-view="' + view + '">' + esc(view[0].toUpperCase() + view.slice(1)) + '</button>';
    }).join('');
    var shifts = (ui.liveShifts || []).slice(0, 6).map(function (row) {
      return '<div class="card"><strong>' + esc(row.role || 'Shift') + '</strong><div class="meta">' + esc((row.shift_date || row.date || '') + ' · ' + (row.start_local || '') + '–' + (row.end_local || '')) + '</div></div>';
    }).join('');
    var scheduleWhere = (store.schoolScope || 'all') === 'all' ? 'All Schools' : uiLib.school(store.schoolScope).name;
    var manager = window.CrmScheduler ? window.CrmScheduler.panelHtml(schedCtx()) : '';
    var ready = window.CrmScheduler && !liveDesk() ? window.CrmScheduler.readyHtml(deskPeople(), store.today, esc, inView) : '';
    var formOpen = ui.schedOpen === 'new' || ui.schedOpen === 'edit' || ui.schedOpen === 'exceptions' || (liveDesk() && window.CrmScheduleLive.formOpen());
    var head = '<div class="sched-head"><div class="sched-title"><h1>Schedule</h1>' +
      '<p class="lede">' + esc(scheduleWhere) + (liveDesk() ? '. Tap a class to see who is coming. Camps, tests, and parties are in Events.' : '. Tap a class to see the sample roster. Camps, tests, and parties are in Events.') + '</p></div></div>';
    var classPane = '<p class="note sched-note">' + (uiLib.dataMode() === 'live'
      ? 'This is the class list families book from. A change here is what they see.'
      : 'Practice schedule. Changes stay on this device. Families do not see them yet.') + '</p>' +
      (window.CrmRankEvents && uiLib.dataMode() !== 'live' ? window.CrmRankEvents.privateLessonHtml(esc, store.privateLessonClasses) : '') +
      (formOpen ? manager : '') +
      dayStrip() +
      '<div class="chips sched-views" role="group" aria-label="Calendar view">' + viewChips + '</div>' + viewBody() +
      (formOpen ? '' : manager) +
      ready +
      (shifts ? '<h2>' + (liveDesk() ? 'Shifts' : 'Sandbox shifts') + '</h2>' + shifts : '') +
      '<h2>Bookings and waitlist</h2>' + bookingList();
    var page = '<div class="sched-page">' + head + (liveDesk() ? '' : uiLib.liveNote(ui.liveNote)) + classPane + '</div>';
    if (!isIpadLandscape()) return page;
    return '<div class="ipad-split sched-split" data-split="schedule"><div class="ipad-split-master">' + page +
      '</div><aside class="ipad-split-detail" aria-label="Class roster">' + classRosterPane() + '</aside></div>';
  }

  function dayStrip() {
    var html = '';
    var i;
    for (i = 0; i < 14; i++) {
      var iso = rules.addDays(store.today, i);
      var closed = dayShut(iso);
      var on = ui.day === iso;
      var label = rules.prettyDate(iso).split(',')[0];
      var dayNum = Number(String(iso).slice(8));
      html += '<button type="button" class="day-chip' + (on ? ' on' : '') + (closed ? ' closed' : '') + '" data-act="pick-day" data-date="' + iso + '"><b>' + esc(label) + '</b><span>' + dayNum + '</span>' + (closed ? '<small>Closed</small>' : '') + '</button>';
    }
    return '<div class="day-strip" aria-label="Next 14 days">' + html + '</div>';
  }

  function classesBetween(from, to) {
    if (liveDesk()) {
      return (ui.liveSessions || []).filter(function (cls) {
        return cls.date >= from && cls.date <= to && inView(cls.locationId);
      });
    }
    var rows = [];
    var cursor = rules.mondayOf(from);
    var last = rules.mondayOf(to);
    while (cursor <= last) {
      rows = rows.concat(rules.classesForWeek(cursor));
      cursor = rules.addDays(cursor, 7);
    }
    return rows.concat(store.duplicated || []).filter(function (cls) {
      return cls.date >= from && cls.date <= to && inView(cls.locationId);
    });
  }

  function anyOpen(iso) {
    return previewSchools().some(function (school) {
      if (!inView(school.id) || !rules.schoolOpen(school.id, iso)) return false;
      var closures = liveDesk() ? window.CrmScheduleLive : window.CrmScheduler;
      if (closures && closures.dayClosed(school.id, iso)) return false;
      return true;
    });
  }

  /* Hide canceled: a class that was canceled and replaced does not sit beside its replacement.
   * On for the day view and off for the week until somebody changes it. Kept on this device for each login. */
  var HIDE_CANCELED_KEY = 'lvlupScheduleHideCanceled';
  function hideCanceledBag() {
    try { return JSON.parse(localStorage.getItem(HIDE_CANCELED_KEY) || '{}') || {}; } catch (err) { return {}; }
  }
  function hideCanceled(view) {
    var mine = hideCanceledBag()[foldWho()] || {};
    return typeof mine[view] === 'boolean' ? mine[view] : view === 'day';
  }
  function setHideCanceled(view, on) {
    var bag = hideCanceledBag();
    var mine = bag[foldWho()] || {};
    mine[view] = on === true;
    bag[foldWho()] = mine;
    try { localStorage.setItem(HIDE_CANCELED_KEY, JSON.stringify(bag)); } catch (err) { /* private mode */ }
  }
  function isCanceled(cls) { return cls.status === 'cancelled'; }
  /** The classes of a day as the schedule lists them now. */
  function schedRows(iso, view) {
    var rows = classesHere(iso);
    return hideCanceled(view) ? rows.filter(function (cls) { return !isCanceled(cls); }) : rows;
  }
  /** A day reads as closed only when no class runs on it: one that staff put back is a class. */
  function dayShut(iso) {
    return !anyOpen(iso) && !classesHere(iso).some(function (cls) { return !isCanceled(cls); });
  }
  function hideCanceledBar(view, hidden) {
    var on = hideCanceled(view);
    return '<div class="sched-hide"><button type="button" class="chip' + (on ? ' on' : '') + '" data-act="sched-hide-canceled" aria-pressed="' + (on ? 'true' : 'false') + '">Hide canceled</button>' +
      (on && hidden ? '<span class="meta">' + (hidden === 1 ? '1 canceled class is hidden.' : hidden + ' canceled classes are hidden.') + '</span>' : '') + '</div>';
  }

  function viewBody() {
    if (ui.view === 'month') return monthGrid();
    if (ui.view === 'week') {
      var monday = rules.mondayOf(ui.day);
      return hideCanceledBar('week', classesBetween(monday, rules.addDays(monday, 6)).filter(isCanceled).length) + weekGrid() + weekStack();
    }
    var rows = schedRows(ui.day, 'day');
    var hidden = classesHere(ui.day).length - rows.length;
    var empty = dayShut(ui.day) ? 'Closed this day.' : 'No classes this day.';
    return hideCanceledBar('day', hidden) + '<h2 class="sched-day">' + esc(rules.prettyDate(ui.day)) + '</h2>' + (rows.length ? '<div class="sched-list">' + rows.map(signupRow).join('') + '</div>' : '<p class="quiet">' + empty + '</p>');
  }

  function monthGrid() {
    var cells = rules.monthCells(ui.day);
    var parts = String(ui.day).split('-');
    var from = parts[0] + '-' + parts[1] + '-01';
    var lastDay = new Date(Date.UTC(Number(parts[0]), Number(parts[1]), 0)).getUTCDate();
    var to = parts[0] + '-' + parts[1] + '-' + String(lastDay).padStart(2, '0');
    var counts = {};
    // Classes that run. A canceled class is not one of the day's classes.
    classesBetween(from, to).forEach(function (cls) {
      if (!isCanceled(cls)) counts[cls.date] = (counts[cls.date] || 0) + 1;
    });
    return '<div class="cal month-cal">' + ['S', 'M', 'T', 'W', 'T', 'F', 'S'].map(function (d) { return '<div class="dow">' + d + '</div>'; }).join('') +
      cells.map(function (cell) {
        if (!cell.inMonth) return '<span></span>';
        var count = counts[cell.iso] || 0;
        var closed = !count && !anyOpen(cell.iso);
        var label = closed ? 'Closed' : (count + (count === 1 ? ' class' : ' classes'));
        var chips = '';
        if (!closed && count) {
          var n = Math.min(count, 4);
          chips = '<span class="day-chips" aria-hidden="true">' + new Array(n + 1).join('<i></i>') + '</span>';
        }
        var cls = (cell.iso === ui.day ? ' on' : '') + (count ? ' has' : '') + (closed ? ' closed' : '');
        return '<button type="button" class="' + cls + '" data-act="pick-day" data-date="' + cell.iso + '"><b>' + cell.day + '</b><span class="meta">' + esc(label) + '</span>' + chips + '</button>';
      }).join('') + '</div>';
  }

  function weekGrid() {
    var monday = rules.mondayOf(ui.day);
    var startMin = 9 * 60;
    var endMin = 20 * 60 + 30;
    var px = 46;
    var height = ((endMin - startMin) / 60) * px;
    var html = '<div class="timegrid" role="grid" aria-label="Week">';
    html += '<div class="tg-head">Time</div>';
    var offset;
    for (offset = 0; offset < 7; offset++) {
      var iso = rules.addDays(monday, offset);
      html += '<button type="button" class="tg-head" data-act="pick-day" data-date="' + iso + '">' + esc(rules.prettyDate(iso)) + '</button>';
    }
    html += '<div class="tg-times" style="height:' + height + 'px">';
    var t;
    for (t = startMin; t < endMin; t += 60) {
      html += '<div class="tg-hour" style="top:' + (((t - startMin) / 60) * px) + 'px">' + esc(rules.prettyTime(rules.hhmm(t))) + '</div>';
    }
    html += '</div>';
    for (offset = 0; offset < 7; offset++) {
      var day = rules.addDays(monday, offset);
      var rows = schedRows(day, 'week').slice().sort(function (a, b) { return a.time.localeCompare(b.time); });
      html += '<div class="tg-day" style="height:' + height + 'px">';
      var windows = [];
      previewSchools().forEach(function (school) {
        if (!inView(school.id)) return;
        var open = rules.schoolOpen(school.id, day);
        if (open) windows.push(open);
      });
      windows.sort(function (a, b) { return a.start - b.start; });
      var merged = [];
      windows.forEach(function (window) {
        var last = merged[merged.length - 1];
        if (last && window.start <= last.end) last.end = Math.max(last.end, window.end);
        else merged.push({ start: window.start, end: window.end });
      });
      var cursor = startMin;
      merged.forEach(function (window) {
        var topStart = Math.max(window.start, startMin);
        if (topStart > cursor) html += '<div class="tg-shade" style="top:' + (((cursor - startMin) / 60) * px) + 'px;height:' + (((topStart - cursor) / 60) * px) + 'px"></div>';
        cursor = Math.max(cursor, Math.min(window.end, endMin));
      });
      if (!merged.length) html += '<div class="tg-shade" style="top:0;height:' + height + 'px"></div>';
      else if (cursor < endMin) html += '<div class="tg-shade" style="top:' + (((cursor - startMin) / 60) * px) + 'px;height:' + (((endMin - cursor) / 60) * px) + 'px"></div>';
      var laneEnd = [];
      rows.forEach(function (cls) {
        var start = rules.minutesOf(cls.time);
        var end = start + (cls.dur || 50);
        var lane = 0;
        while (laneEnd[lane] > start) lane += 1;
        cls.lane = lane;
        laneEnd[lane] = end;
      });
      rows.forEach(function (cls) {
        var start = rules.minutesOf(cls.time);
        var dur = cls.dur || 50;
        var top = ((start - startMin) / 60) * px;
        var blockH = Math.max(28, (dur / 60) * px - 3);
        var inset = Math.min(cls.lane, 2) * 12;
        var where = (store.schoolScope || 'all') === 'all' ? uiLib.school(cls.locationId).name + ' · ' : '';
        html += '<button type="button" class="tg-class ' + (cls.program === 'Go Ninja' ? 'ninja' : 'lvlup') + (cls.status === 'cancelled' ? ' off' : '') + '" style="top:' + top + 'px;height:' + blockH + 'px;left:' + (inset + 2) + 'px;right:4px" data-act="class-open" data-id="' + esc(cls.id) + '"><b>' + esc(cls.title) + '</b><small>' + (cls.firstClass ? 'First class · ' : '') + esc(where + rules.prettyTime(cls.time)) + '</small></button>';
      });
      html += '</div>';
    }
    html += '</div>';
    return '<div class="timegrid-scroll">' + html + '</div>';
  }

  function weekStack() {
    var monday = rules.mondayOf(ui.day);
    var html = '<div class="week-stack">';
    var offset;
    for (offset = 0; offset < 7; offset++) {
      var iso = rules.addDays(monday, offset);
      var rows = schedRows(iso, 'week');
      html += '<section class="week-day"><h3>' + esc(rules.prettyDate(iso)) + '</h3>';
      if (!rows.length) html += '<p class="quiet">' + (dayShut(iso) ? 'Closed.' : 'No classes.') + '</p>';
      else html += rows.map(signupRow).join('');
      html += '</section>';
    }
    html += '</div>';
    return html;
  }

  function signupCounts(cls) {
    if (liveDesk()) {
      return { enrolled: Number(cls.booked) || 0, capacity: Number(cls.capacity) || 0, waitlist: Number(cls.waitlisted) || 0 };
    }
    return rules.classHeadcount(cls, store.bookings || []);
  }

  function signupRow(cls) {
    var counts = signupCounts(cls);
    var pct = counts.capacity ? Math.max(0, Math.min(100, Math.round((counts.enrolled / counts.capacity) * 100))) : 0;
    var full = counts.capacity && counts.enrolled >= counts.capacity;
    var wait = counts.waitlist ? '<span class="signup-wait">' + counts.waitlist + ' waitlist</span>' : '';
    // The membership/credit gate is the same on nearly every class, so it stays on the
    // tap-through class detail rather than repeating on every dense day-list row.
    var cancelled = cls.status === 'cancelled' && liveDesk() ? '<span class="meta">Canceled' + (cls.cancelReason ? ' · ' + esc(cls.cancelReason) : '') + '</span>'
      : cls.status === 'cancelled' ? '<span class="meta">Cancelled · ' + (cls.bookingsPolicy === 'cancel' ? 'bookings cancelled' : 'bookings kept') + '</span>' : '';
    return '<button type="button" class="card signup-row' + (full ? ' full' : '') + (cls.status === 'cancelled' ? ' off' : '') + '" data-act="class-open" data-id="' + esc(cls.id) + '">' +
      '<span class="signup-time">' + esc(rules.prettyTime(cls.time)) + '</span>' +
      '<span class="signup-name"><strong>' + esc(cls.title) + '</strong> <span class="meta">' + esc(uiLib.school(cls.locationId).name) + '</span>' + (cls.firstClass ? ' <span class="badge">First class</span>' : '') + cancelled + '</span>' +
      '<span class="signup-count">' + counts.enrolled + '/' + counts.capacity + wait + '</span>' +
      '<span class="bar" aria-hidden="true"><span style="width:' + pct + '%"></span></span></button>';
  }

  function classById(id) {
    var from = rules.addDays(store.today, -7);
    var to = rules.addDays(store.today, 21);
    var rows = classesBetween(from, to).concat(store.duplicated || []);
    return rows.filter(function (cls) { return cls.id === id; })[0] || null;
  }

  function rosterNames(cls) {
    var counts = signupCounts(cls);
    if (liveDesk()) {
      var live = ui.liveSessionRoster || [];
      var enrolledLive = live.filter(function (row) { return row.status !== 'waitlist'; }).map(function (row) {
        return { label: ((row.firstName || '') + ' ' + (row.lastName || '')).trim() || 'Student', badge: '' };
      });
      var waitLive = live.filter(function (row) { return row.status === 'waitlist'; }).map(function (row) {
        return { label: ((row.firstName || '') + ' ' + (row.lastName || '')).trim() || 'Student', badge: '' };
      });
      counts = { enrolled: enrolledLive.length, capacity: cls.capacity || enrolledLive.length, waitlist: waitLive.length };
      return { enrolled: enrolledLive, waitlist: waitLive, counts: counts };
    }
    var named = (store.bookings || []).filter(function (row) {
      return row.classId === cls.id && row.status === 'booked';
    }).map(function (row) {
      var who = uiLib.person(row.personId);
      return { label: who.first + ' ' + who.last, badge: registrationBadgeHtml(who) };
    });
    var generated = [];
    var seed = 0;
    var i;
    for (i = 0; i < String(cls.id).length; i++) seed = (seed + String(cls.id).charCodeAt(i) * (i + 1)) % 997;
    for (i = 0; i < (Number(cls.booked) || 0); i++) generated.push({ label: rules.samplePersonName(seed + i), badge: '' });
    var wait = (store.bookings || []).filter(function (row) {
      return row.classId === cls.id && row.status === 'waitlist';
    }).map(function (row) {
      var who = uiLib.person(row.personId);
      return { label: who.first + ' ' + who.last, badge: registrationBadgeHtml(who) };
    });
    return { enrolled: generated.concat(named), waitlist: wait, counts: counts };
  }

  function pullSessionRoster(id) {
    ui.liveSessionRosterError = '';
    uiLib.api('/v1/schedule/sessions/' + encodeURIComponent(id) + '/roster').then(function (res) {
      if (ui.classOpen !== id) return;
      if (res.ok && res.body && Array.isArray(res.body.roster)) { ui.liveSessionRoster = res.body.roster; ui.liveSessionCanMark = res.body.canMark === true; }
      else ui.liveSessionRosterError = res.offline ? 'The CRM did not answer. This list did not load.' : 'This list did not load.';
      ui.holdScroll = true;
      render();
    });
  }

  function tryAgainHtml(message, act) {
    return '<div class="note" role="alert"><p>' + esc(message) + '</p><button type="button" class="big" data-act="' + act + '">Try again</button></div>';
  }

  /** Only where classes are limited by membership: a missed class counts until staff cancel the booking. */
  function missedHtml(row, name, said) {
    if (!row.missed) return '';
    var ask = ui.missedAsk === row.id;
    var off = ui.missedBusy ? ' disabled' : '';
    return '<div class="ci-missed"><span>' + (ask ? 'Cancel this booking? Then it does not use up a class.' : (said ? '' : 'Did not check in. ') + 'It uses up a class of that week.') + '</span>' +
      (ask ? '<button type="button" class="textbtn" data-act="missed-cancel" data-id="' + esc(row.id) + '" aria-label="Yes, cancel the booking of ' + esc(name) + '"' + off + '>Yes, cancel it</button><button type="button" class="textbtn" data-act="missed-ask" data-id=""' + off + '>Keep it</button>'
        : '<button type="button" class="textbtn" data-act="missed-ask" data-id="' + esc(row.id) + '" aria-label="Cancel the booking of ' + esc(name) + '"' + off + '>Cancel booking</button>') + '</div>';
  }

  function cancelMissed(id) {
    if (ui.missedBusy) return;
    var open = ui.classOpen;
    ui.missedBusy = true;
    ui.holdScroll = true;
    render();
    uiLib.api('/v1/bookings/' + encodeURIComponent(id) + '/cancel', { method: 'POST', body: {} }).then(function (res) {
      ui.missedBusy = false;
      ui.missedAsk = '';
      if (res.ok && res.body && res.body.cancelled) toast('ok', 'Booking canceled. It does not use up a class now.');
      else toast('bad', res.offline ? 'The CRM did not answer. Open the class again to see if it was canceled.' : ((res.body && res.body.error && res.body.error.message) || 'The booking was not canceled.'));
      ui.holdScroll = true;
      render();
      if (open && ui.classOpen === open) pullSessionRoster(open);
      // The same class can be open on Today, behind the list or by itself.
      if (ui.tab === 'today') askHomeRosters(true);
      if (window.CrmClassList && window.CrmClassList.changed) window.CrmClassList.changed('');
    });
  }

  /** One line per student with a check-in button on the day of the class. */
  function liveRosterHtml(cls) {
    if (ui.liveSessionRosterError) return tryAgainHtml(ui.liveSessionRosterError, 'retry-roster');
    if (!ui.liveSessionRoster) return '<p class="quiet">Loading the list…</p>';
    if (!ui.liveSessionRoster.length) return '<p class="quiet">No one is booked in this class yet.</p>';
    function line(row) {
      if (row.leadId && window.CrmFirstClass) return window.CrmFirstClass.rosterHtml(row, cls.locationId, window.CrmFirstClass.canBook());
      var name = ((row.firstName || '') + ' ' + (row.lastName || '')).trim() || 'Student';
      var state = row.kind === 'trial' || !row.memberId ? { action: '<span class="badge">Trial</span>' }
        : window.CrmCheckIn.rosterHtml(esc, { id: row.memberId, name: name, school: cls.locationId }, row, { sessionId: cls.id, today: cls.date === store.today, canMark: ui.liveSessionCanMark });
      var label = '<strong>' + esc(name) + '</strong>' + (state.note ? '<span class="meta' + (state.good ? ' ci-in' : '') + '">' + esc(state.note) + '</span>' : '') + (row.accessNote ? '<span class="ci-note">' + esc(row.accessNote) + '</span>' : '');
      return '<div class="ci-row">' + (row.memberId ? '<button type="button" class="ci-who" data-act="open-member" data-id="' + esc(row.memberId) + '" data-name="' + esc(name) + '">' + label + '</button>' : '<span class="ci-who">' + label + '</span>') + state.action + '</div>' + missedHtml(row, name, state.note);
    }
    var waiting = ui.liveSessionRoster.filter(function (row) { return row.status === 'waitlist'; });
    return ui.liveSessionRoster.filter(function (row) { return row.status !== 'waitlist'; }).map(line).join('') +
      (waiting.length ? '<h3>Waitlist</h3>' + waiting.map(line).join('') : '');
  }

  function classRosterPane() {
    if (!ui.classOpen) {
      return '<div class="ipad-empty"><strong>Class roster</strong><p>Tap a class to check students in beside the list.</p></div>';
    }
    var cls = classById(ui.classOpen);
    if (!cls) return '<div class="ipad-empty"><strong>Class roster</strong><p>That class is not on this day.</p></div>';
    var ownList = liveDesk() ? window.CrmClassList : null;
    var roster = rosterNames(cls);
    var names = roster.enrolled.map(function (row) {
      return '<li>' + esc(row.label) + row.badge + '</li>';
    }).join('');
    var wait = roster.waitlist.length ? '<h3>Waitlist</h3><ul class="roster-list">' + roster.waitlist.map(function (row) {
      return '<li>' + esc(row.label) + row.badge + '</li>';
    }).join('') + '</ul>' : '';
    return '<div class="roster-pane"><div class="split"><h2>' + esc(cls.title) + '</h2>' +
      '<button type="button" class="sheet-close" data-act="class-close">' + uiLib.icon('x') + ' Close</button></div>' +
      '<p class="lede">' + esc(rules.prettyDate(cls.date) + ' · ' + rules.prettyTime(cls.time) + ' · ' + uiLib.school(cls.locationId).name) + '</p>' +
      (ownList ? '' : '<p class="meta">' + (liveDesk() ? signupCounts(cls).enrolled + ' booked' + (signupCounts(cls).capacity ? ', room for ' + signupCounts(cls).capacity : '') + '.' : roster.counts.enrolled + ' of ' + roster.counts.capacity + ' enrolled. Sample names.') + '</p>') +
      classComposeActions(cls) +
      (ownList ? ownList.html(cls, classListCtx(isIpadLandscape() && ui.tab === 'schedule' ? 'side' : 'sheet')) : liveDesk() ? liveRosterHtml(cls) : '<ul class="roster-list">' + names + '</ul>' + wait) +
      (window.CrmScheduler ? window.CrmScheduler.rosterExtra(cls, schedCtx()) : '') +
      (window.CrmTools ? window.CrmTools.participantHtml(cls.id) : '') +
      (liveDesk() ? '' : '<button type="button" class="big" data-act="duplicate" data-id="' + esc(cls.id) + '">Duplicate session</button>') + '</div>';
  }

  function classRosterSheet() {
    if (!ui.classOpen) return '';
    if (isIpadLandscape() && ui.tab === 'schedule') return '';
    var cls = classById(ui.classOpen);
    if (!cls) return '';
    return '<div class="sheet roster-sheet"><button type="button" class="sheet-back" data-act="class-close" aria-label="Close"></button><div class="panel" role="dialog" aria-label="' + esc(cls.title) + ' roster">' +
      classRosterPane() + '</div></div>';
  }

  function registrationBadgeHtml(person) {
    var blocks = (person && person.registrationBlocks) || [];
    var html = '';
    if (blocks.indexOf('past_due') >= 0) html += '<span class="badge bad">Past due</span>';
    if (blocks.indexOf('no_payment_method') >= 0) html += '<span class="badge bad">No card</span>';
    return html;
  }

  function bookNextHtml(who, next) {
    var blocks = (who && who.registrationBlocks) || [];
    if (!blocks.length) {
      return '<button type="button" class="big primary" data-act="book-next" data-id="' + esc(next.id) + '">Book into ' + esc(next.title) + '</button>';
    }
    var note = blocks.indexOf('past_due') >= 0
      ? 'Your account has a past-due balance.'
      : 'Please update your payment method.';
    return '<p class="meta">' + esc(note) + ' A school lead, ops, or admin can book with a reason.</p>' +
      '<label>Reason<textarea id="book-override-reason"></textarea></label>' +
      '<button type="button" class="big primary" data-act="book-next" data-id="' + esc(next.id) + '">Book anyway</button>';
  }

  function bookingList() {
    if (liveDesk()) {
      var openClass = ui.classOpen && classById(ui.classOpen);
      if (openClass && window.CrmClassList) return window.CrmClassList.html(openClass, classListCtx('below'));
      return openClass ? liveRosterHtml(openClass) : '<p class="quiet">Tap a class to see who is booked.</p>';
    }
    var ids = classesHere(ui.day).map(function (cls) { return cls.id; });
    var rows = store.bookings.filter(function (row) { return ids.indexOf(row.classId) >= 0 && row.status !== 'cancelled'; });
    if (!rows.length) return '<p class="quiet">No one booked from the member app yet.</p>';
    return rows.map(function (row) {
      var who = uiLib.person(row.personId);
      var cls = classesHere(ui.day).filter(function (item) { return item.id === row.classId; })[0];
      var where = cls ? uiLib.school(cls.locationId).name + ' · ' + cls.title + ' · ' + rules.prettyTime(cls.time) : 'Class';
      return '<div class="card"><strong>' + esc(who.first + ' ' + who.last) + '</strong>' + registrationBadgeHtml(who) + '<div class="meta">' + esc(where + ' · ' + (row.status === 'waitlist' ? 'Waitlist' : 'Booked from the member app')) + '</div></div>';
    }).join('');
  }

  function qboEdits() {
    try {
      var saved = JSON.parse(localStorage.getItem('lvlupQboMapV1') || '[]');
      return Array.isArray(saved) ? saved : [];
    } catch (err) { return []; }
  }

  function qboIsLive() { return !!(uiLib.apiBase() && uiLib.token()); }

  function qboQueryKey() {
    var pass = window.CrmGrowth && store.growth && store.growth.passExport !== false ? 'pass' : 'card';
    return [ui.qboEntity, ui.qboPeriod, ui.qboFrom, ui.qboThrough, store.today, uiLib.apiBase(), qboIsLive() ? '1' : '0', pass].join('|');
  }

  function ensureQboLive() {
    if (!qboIsLive()) { ui.qboRemote = null; ui.qboLiveKey = ''; return; }
    var key = qboQueryKey();
    if (ui.qboLiveKey === key) return;
    ui.qboLiveKey = key;
    var params = new URLSearchParams({ entity: ui.qboEntity, period: ui.qboPeriod, format: 'preview', asOf: store.today });
    if (!store.growth || store.growth.passExport !== false) params.set('passThrough', '1');
    if (ui.qboPeriod === 'custom') {
      if (ui.qboFrom) params.set('from', ui.qboFrom);
      if (ui.qboThrough) params.set('through', ui.qboThrough);
    }
    fetch(uiLib.apiBase() + '/v1/financials/quickbooks-export?' + params.toString(), {
      headers: { authorization: 'Bearer ' + uiLib.token() },
    }).then(function (res) {
      return res.json().then(function (body) { return { ok: res.ok, body: body }; });
    }).then(function (res) {
      if (ui.qboLiveKey !== key) return;
      ui.qboRemote = res.ok ? res.body : null;
      ui.qboLiveError = res.ok ? '' : ((res.body && res.body.error && res.body.error.message) || 'Could not load the export.');
      render();
    }).catch(function () {
      if (ui.qboLiveKey !== key) return;
      ui.qboRemote = null;
      ui.qboLiveError = 'Could not reach the sandbox API. Showing the sample file.';
      render();
    });
  }

  function qboLocal() {
    var catalog = window.LvlupQbo.applyMappingEdits(window.LvlupQbo.defaultCatalog(), qboEdits());
    return window.LvlupQbo.buildQuickbooksExport({
      entity: ui.qboEntity,
      period: ui.qboPeriod,
      from: ui.qboFrom,
      through: ui.qboThrough,
      asOf: store.today,
      catalog: catalog,
      feeSchedule: window.CrmGrowth ? window.CrmGrowth.exportSchedule(store) : undefined,
    });
  }

  function qboReport() {
    if (ui.qboPeriod === 'custom' && (!ui.qboFrom || !ui.qboThrough)) return null;
    if (qboIsLive() && ui.qboRemote && ui.qboRemote.entities) return ui.qboRemote;
    try { return qboLocal(); }
    catch (err) { ui.qboLiveError = err && err.message ? err.message : 'Check the dates.'; return null; }
  }

  function qboField(id, field, fallback) {
    var lists = [ui.qboDraft || [], qboEdits()];
    for (var i = 0; i < lists.length; i++) {
      var hit = lists[i].filter(function (row) { return row.id === id; })[0];
      if (hit && hit[field] != null) return hit[field];
    }
    return fallback;
  }

  function downloadText(filename, text) {
    var blob = new Blob([text], { type: 'text/csv;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1500);
  }

  function qboDownload(kind) {
    var report = qboReport();
    if (!report) { toast('bad', 'Choose a start and end date first.'); return; }
    var files = kind === 'journal' ? (report.journalFiles || []) : (report.files || []);
    if (!files.length) { toast('bad', 'Nothing to download for that range.'); return; }
    files.forEach(function (file, index) {
      setTimeout(function () { downloadText(file.filename, file.body); }, index * 250);
    });
    var fromApi = qboIsLive() && ui.qboRemote;
    var count = files.length === 1 ? 'Saved the file. ' : 'Saved ' + files.length + ' files. ';
    toast('ok', count + (fromApi ? 'Loaded from the sandbox export. Nothing was sent to QuickBooks.' : 'Demo file on this iPad. Nothing was sent to QuickBooks.'));
  }

  function qboCard() {
    ensureQboLive();
    var entities = [
      ['all', 'All 3 Entities'],
      ['moh', "Moh's Martial Arts LLC"],
      ['lvlup2', 'LVLUP Martial Arts 2 LLC'],
      ['lvlup3', 'LVLUP Martial Arts 3 LLC'],
    ];
    var periods = [['month', 'This Month'], ['last', 'Last Month'], ['custom', 'Custom']];
    var pills = function (rows, current, act) {
      return '<div class="qbo-pill-row" role="group">' + rows.map(function (row) {
        return '<button type="button" class="chip' + (current === row[0] ? ' on' : '') + '" data-act="' + act + '" data-id="' + esc(row[0]) + '">' + esc(row[1]) + '</button>';
      }).join('') + '</div>';
    };
    var report = qboReport();
    var dates = ui.qboPeriod === 'custom'
      ? '<div class="qbo-dates"><label>Start<input id="qbo-from" type="date" value="' + esc(ui.qboFrom) + '"></label><label>End<input id="qbo-through" type="date" value="' + esc(ui.qboThrough) + '"></label></div>'
      : '';
    if (!report) {
      return qboShell(pills(entities, ui.qboEntity, 'qbo-entity'), pills(periods, ui.qboPeriod, 'qbo-period'), dates, '<p class="lede">Choose both dates. The file stays on this iPad until you download it.</p>');
    }
    var view = report.entities.length === 1 ? report.entities[0] : null;
    var cats = view ? view.categories : report.summary.categories;
    var totals = view ? view.totals : report.summary;
    var balanced = view ? view.journal.balanced && view.totals.formulaOk : report.summary.balanced;
    var mode = qboIsLive() && ui.qboRemote ? 'Live sandbox' : 'Demo';
    var splits = report.entities.length > 1
      ? '<div class="qbo-entity-totals">' + report.entities.map(function (entity) {
        return '<div><span>' + esc(entity.legalName) + '</span><strong>' + esc(uiLib.money(entity.totals.depositCents)) + '</strong></div>';
      }).join('') + '</div>'
      : '';
    var table = '<div class="qbo-table-wrap"><table class="qbo-table"><thead><tr><th>Category</th><th>Count</th><th>Gross</th><th>Refunds</th><th>Fees</th><th>Net</th></tr></thead><tbody>' +
      cats.map(function (row) {
        return '<tr><td class="qbo-name"><strong>' + esc(row.name) + '</strong><span class="qbo-acct">' + esc(row.accountName) + '</span></td>' +
          '<td class="qbo-nums" data-label="Count">' + esc(row.count) + '</td>' +
          '<td class="qbo-nums" data-label="Gross">' + esc(uiLib.money(row.grossCents)) + '</td>' +
          '<td class="qbo-nums" data-label="Refunds">' + esc(uiLib.money(row.refundCents)) + '</td>' +
          '<td class="qbo-nums" data-label="Fees">' + esc(uiLib.money(row.feeCents)) + '</td>' +
          '<td class="qbo-nums" data-label="Net">' + esc(uiLib.money(row.netCents)) + '</td></tr>';
      }).join('') + '</tbody></table></div>';
    var check = '<div class="qbo-check' + (balanced ? '' : ' bad') + '" role="status">' +
      (balanced ? 'Debits = Credits' : 'Out of balance') +
      ' · Net = Gross − Refunds − Fees · Deposit ' + esc(uiLib.money(totals.depositCents)) +
      ' · Family credits ' + esc(uiLib.money(totals.creditCents)) + '</div>';
    var note = ui.qboLiveError ? '<div class="toast bad" role="alert">' + esc(ui.qboLiveError) + '</div>' : '';
    return qboShell(pills(entities, ui.qboEntity, 'qbo-entity'), pills(periods, ui.qboPeriod, 'qbo-period'), dates,
      note + splits + check +
      '<div class="qbo-actions"><button type="button" class="big primary" data-act="qbo-csv">Download QuickBooks CSV</button>' +
      '<button type="button" class="big" data-act="qbo-journal">Download QBO Journal Entry CSV</button>' +
      '<button type="button" class="big qbo-edit" data-act="qbo-map">Edit QuickBooks Account Names</button></div>' +
      table +
      '<p class="meta">' + esc(mode) + ' · ' + esc(report.period.label) + ' · ' + esc(report.period.from) + ' to ' + esc(report.period.through) + '. Nothing is charged.</p>');
  }

  function qboShell(entities, periods, dates, body) {
    return '<section class="qbo-card" id="qbo-export" data-qbo="export">' +
      '<div class="qbo-top"><div class="qbo-logos">' + uiLib.logo('mark') + uiLib.logo('go') + '</div>' +
      '<div class="qbo-copy"><p class="qbo-kicker">QuickBooks</p><h2>QuickBooks Export</h2>' +
      '<p class="lede">One file per LLC. Account names match the chart of accounts. Nothing is sent to QuickBooks.</p></div></div>' +
      entities + periods + dates + body + '</section>';
  }

  function qboDrawer() {
    if (!ui.qboMap || !window.LvlupQbo) return '';
    var catalog = window.LvlupQbo.defaultCatalog();
    var block = function (title, rows, account) {
      return '<h2 class="qbo-brand">' + esc(title) + '</h2>' + rows.map(function (row) {
        var accountField = account
          ? '<label>QuickBooks account name<input id="qbo-acct-' + esc(row.id) + '" value="' + esc(qboField(row.id, 'accountName', row.accountName)) + '" autocomplete="off"></label>'
          : '';
        var classLabel = account ? 'Class, if it should not follow the school' : 'QuickBooks class / location';
        return '<div class="card qbo-map-row"><strong>' + esc(row.name) + '</strong>' + accountField +
          '<label>' + esc(classLabel) + '<input id="qbo-class-' + esc(row.id) + '" value="' + esc(qboField(row.id, 'className', row.className)) + '" autocomplete="off"></label></div>';
      }).join('');
    };
    return '<div class="drawer qbo-drawer" data-qbo="mapping"><div class="panel"><button type="button" class="textbtn" data-act="qbo-map-close">Close</button>' +
      '<div class="qbo-logos">' + uiLib.logo('mark') + uiLib.logo('go') + '</div>' +
      '<h1>Edit QuickBooks Account Names</h1><p class="lede">Change a name once. The next download uses it. Nothing is posted to QuickBooks.</p>' +
      (ui.qboMapError ? '<div class="toast bad" role="alert">' + esc(ui.qboMapError) + '</div>' : '') +
      block('LVLUP Martial Arts', catalog.categories.filter(function (row) { return row.brand === 'lvlup'; }), true) +
      block('Go Ninja', catalog.categories.filter(function (row) { return row.brand === 'goninja'; }), true) +
      block('Refunds, fees, and the deposit', catalog.accounts, true) +
      block('School class / location', catalog.schools, false) +
      '<button type="button" class="big primary" data-act="qbo-map-save">Save account names</button>' +
      '<button type="button" class="big" data-act="qbo-map-reset">Restore suggested names</button></div></div>';
  }

  function saveQboMap() {
    var catalog = window.LvlupQbo.defaultCatalog();
    var edits = [];
    catalog.categories.concat(catalog.accounts).forEach(function (row) {
      var account = document.getElementById('qbo-acct-' + row.id);
      var klass = document.getElementById('qbo-class-' + row.id);
      edits.push({
        id: row.id,
        accountName: account ? account.value : row.accountName,
        className: klass ? klass.value : '',
      });
    });
    catalog.schools.forEach(function (row) {
      var klass = document.getElementById('qbo-class-' + row.id);
      edits.push({ id: row.id, className: klass ? klass.value : row.className });
    });
    try { window.LvlupQbo.applyMappingEdits(window.LvlupQbo.defaultCatalog(), edits); }
    catch (err) {
      ui.qboDraft = edits;
      ui.qboMapError = err && err.message ? err.message : 'Check the account names.';
      render();
      return;
    }
    try { localStorage.setItem('lvlupQboMapV1', JSON.stringify(edits)); } catch (err) { /* private mode */ }
    ui.qboDraft = null;
    ui.qboMapError = '';
    ui.qboMap = false;
    ui.qboLiveKey = '';
    if (qboIsLive()) {
      fetch(uiLib.apiBase() + '/v1/financials/quickbooks-categories', {
        method: 'PUT',
        headers: { authorization: 'Bearer ' + uiLib.token(), 'content-type': 'application/json' },
        body: JSON.stringify({ rows: edits }),
      }).then(function (res) {
        return res.json().then(function (body) { return { ok: res.ok, body: body }; });
      }).then(function (res) {
        toast(res.ok ? 'ok' : 'bad', res.ok ? 'Account names saved in the sandbox. Nothing was posted to QuickBooks.' : ((res.body && res.body.error && res.body.error.message) || 'Could not save.'));
      }).catch(function () {
        toast('ok', 'Saved on this iPad. The sandbox API did not answer.');
      });
      return;
    }
    toast('ok', 'Account names saved on this iPad. Nothing was posted to QuickBooks.');
  }

  /** "All schools" is not all of them when payments are off at one. Say which ones the page covers. */
  function moneyScopeNote() {
    if (!ui.moneySchools || !ui.moneySchools.length || (store.schoolScope || 'all') !== 'all') return '';
    return '<div class="note">Payments here are for ' + esc(ui.moneySchools.map(function (row) { return uiLib.school(row).name; }).join(' and ')) + ' only.</div>';
  }

  function money() {
    var fin = previewFinancials();
    if (liveDesk() && ui.liveBilling && ui.liveBilling.tiles) {
      // Months come back oldest first, and a month with no payments has no row.
      var asOf = String(ui.liveBilling.asOf || '');
      var lastMonth = asOf.slice(5, 7) === '01' ? (Number(asOf.slice(0, 4)) - 1) + '-12' : asOf.slice(0, 5) + ('0' + (Number(asOf.slice(5, 7)) - 1)).slice(-2);
      var lastRow = (ui.liveBilling.months || []).filter(function (row) { return row.key === lastMonth; })[0];
      fin = {
        collectedCents: ui.liveBilling.tiles.collected.cents || 0,
        lastMonthCents: lastRow ? lastRow.collectedCents : 0,
        scheduledCents: (ui.liveBilling.tiles.stillExpected && ui.liveBilling.tiles.stillExpected.cents) || 0,
        pastDueCents: (ui.liveBilling.tiles.pastDue && ui.liveBilling.tiles.pastDue.cents) || 0,
        categories: (ui.liveBilling.categories || []).map(function (row) { return { name: row.label || row.id, cents: row.cents || 0 }; }),
        soldBy: [],
      };
      if (!fin.categories.length) fin.categories = [{ name: 'Paid collections', cents: fin.collectedCents }];
    }
    var max = fin.categories[0].cents || 1;
    var liveMoney = ui.liveBilling && ui.liveBilling.tiles
      ? '<div class="note">' + (liveDesk() ? 'Live paid collections from the CRM. ' : 'Billing summary. ') + (ui.chargesOn ? 'Card charges are on. ' : 'Card charges are off. ') + 'Collected ' + esc(uiLib.money(ui.liveBilling.tiles.collected.cents)) + '.</div>'
      : '';
    var scopeNote = (store.schoolScope || 'all') === 'all' || (liveDesk() && !seesTotals()) ? '' : '<div class="note">' + (liveDesk() ? 'These totals are for ' : 'Vital Stats on Today follows ') + esc(uiLib.school(store.schoolScope).name) + '.</div>';
    // Numbers first (This month → Income by category → Sold by → Transactions link),
    // then the configuration panels tucked into a collapsible Settings section so the
    // page reads as a report rather than a stack of mixed cards.
    var tiles = '<div class="tiles money-tiles"><div class="card"><div class="meta">Collected</div><div class="price">' + esc(uiLib.money(fin.collectedCents)) + '</div></div>' +
      '<div class="card"><div class="meta">Last month</div><div class="price">' + esc(uiLib.money(fin.lastMonthCents)) + '</div></div>' +
      '<div class="card"><div class="meta">Scheduled</div><div class="price">' + esc(uiLib.money(fin.scheduledCents)) + '</div></div>' +
      '<div class="card"><div class="meta">Past due</div><div class="price">' + esc(uiLib.money(fin.pastDueCents)) + '</div></div></div>';
    if (liveDesk() && ui.liveBilling && window.CrmOwnerNumbers) tiles = window.CrmOwnerNumbers.billingTiles(moneyCtx(), ui.liveBilling);
    var categories = fin.categories.map(function (row) {
      return '<div class="card"><div class="split"><strong>' + esc(row.name) + '</strong><span class="tabular">' + esc(uiLib.money(row.cents)) + '</span></div><div class="bar"><span style="width:' + Math.round((row.cents / max) * 100) + '%"></span></div></div>';
    }).join('');
    var soldBy = '<div class="sold" role="table" aria-label="Sold by">' +
      '<div class="sold-row sold-head" role="row"><span role="columnheader">Name</span><span role="columnheader">Memberships</span><span role="columnheader">Amount</span></div>' +
      fin.soldBy.map(function (row) {
        return '<div class="sold-row" role="row"><span data-label="Name">' + esc(row.name) + '</span><span data-label="Memberships">' + esc(row.memberships) + '</span><span class="tabular" data-label="Amount">' + esc(uiLib.money(row.cents)) + '</span></div>';
      }).join('') + '</div>';
    var settings = '<details class="fin-settings"' + (ui.billingSettingsOpen ? ' open' : '') + '><summary><span>Billing settings</span><span class="meta">' + (settingsDesk() ? 'Refunds' : 'Fees · sales tax · refunds' + (liveDesk() ? '' : ' · household discounts · QuickBooks · card campaign')) + '</span></summary>' +
      '<div class="fin-settings-body">' +
      (settingsDesk() ? '<p>Sales tax, tuition fees, and how receipts work are in <a href="#settings-billing">Settings, Payments</a>.</p>' : '') +
      (window.CrmGrowth && !settingsDesk() ? window.CrmGrowth.feePanel(studioCtx()) + window.CrmGrowth.taxPanel(studioCtx()) : '') +
      (window.CrmTransactions ? window.CrmTransactions.controlsHtml(moneyCtx()) : '') +
      (window.CrmHousehold ? window.CrmHousehold.panel(studioCtx()) : '') +
      (liveDesk() ? '' : qboCard()) +
      cardCampaignPanel() +
      '</div></details>';
    var taxReport = window.CrmGrowth && window.CrmGrowth.taxReportHtml && (!liveDesk() || seesMoney()) ? window.CrmGrowth.taxReportHtml(studioCtx()) : '';
    return '<h1>Billing</h1>' + uiLib.liveNote(ui.liveNote) + liveMoney + scopeNote + moneyScopeNote() +
      '<p class="lede">' + (liveDesk() ? ((seesTotals() ? 'Payments collected, before sales tax and card fees. Scheduled and pending payments are not counted. ' : '') + (ui.chargesOn ? 'Card charges are on.' : 'Card charges are off.')) : 'Sign in with finance access to see live totals. Nothing is charged.') + '</p>' +
      (sideNow() === 'goninja' ? '' : '<div class="note">' + esc((data && data.tuitionNote) || 'Belt testing is included with tuition.') + '</div>') +
      '<div class="fin-section-head"><h2>' + (seesTotals() ? 'This month' : 'Payments') + '</h2>' + (can('pos') && mayCash() ? '<button type="button" class="textbtn" data-act="mp-walkin-open">Record cash or a check</button>' : '') + '<button type="button" class="textbtn" data-act="money-view" data-view="transactions">See all transactions →</button></div>' +
      (!liveDesk() ? tiles + '<h2>Income by category</h2>' + categories + '<h2>Sold by</h2>' + soldBy
        : !seesTotals() ? ''
        : ui.liveBilling ? tiles + '<h2>Income by category</h2>' + categories
        : ui.billingError ? tryAgainHtml(ui.billingError, 'retry-billing') : '<p class="quiet">Loading totals…</p>') +
      settings +
      taxReport;
  }

  /** Finance access. The server decides; this only hides a page that would refuse. */
  function seesMoney() { return liveDesk() && ui.seesMoney === true && moneyAt(store.schoolScope || 'all'); }

  /** The Billing pages this login can open. Payroll still runs on made-up hours, so it is not on the live desk. */
  function moneyViews() {
    var items = [['billing', 'Billing'], ['doing', 'How we are doing'], ['run', 'Billing run'], ['transactions', 'Transactions'], ['tax', 'Sales tax'], ['payroll', 'Payroll']];
    return items.filter(function (it) {
      if (!pageReady('money', it[0])) return false;
      if (it[0] === 'doing') return seesDoing();
      if (it[0] === 'run') return seesMoney();
      if (!liveDesk()) return true;
      return it[0] === 'tax' ? seesMoney() : can('billing');
    });
  }
  function moneyViewNow() {
    var items = moneyViews();
    var mine = items.filter(function (it) { return it[0] === (ui.moneyView || 'billing'); })[0];
    return mine ? mine[0] : items.length ? items[0][0] : 'billing';
  }

  function moneyNav() {
    var items = moneyViews();
    return '<div class="chips hq-subnav" aria-label="Billing">' + items.map(function (it) {
      var on = moneyViewNow() === it[0];
      return '<button type="button" class="chip' + (on ? ' on' : '') + '" data-act="money-view" data-view="' + it[0] + '" aria-pressed="' + (on ? 'true' : 'false') + '">' + esc(it[1]) + '</button>';
    }).join('') + '</div>';
  }

  /* ---------------------------------------------------------------------- *
   * Transactions — a filterable ledger of every charge, refund, and credit.
   * Reads the sample ledger (CrmQboExport.QBO_SANDBOX_LINES) and filters by
   * date range, revenue category, payment method, and the header school scope.
   * Preview only — these are sample rows; nothing here charges or posts.
   * ---------------------------------------------------------------------- */

  // Revenue-category labels, keyed by the same ids the ledger + QBO export use.
  var TX_CATEGORIES = [
    ['tuition', 'Tuition', 'LVLUP'], ['events', 'Events', 'LVLUP'], ['tournaments', 'Tournaments', 'LVLUP'],
    ['retail', 'Retail / Pro Shop', 'LVLUP'], ['private_lessons', 'Private Lessons', 'LVLUP'], ['lvlup_parties', 'Birthday Parties', 'LVLUP'],
    ['gn_classes', 'Classes', 'GO NINJA'], ['gn_after_school', 'After School', 'GO NINJA'], ['gn_summer_camp', 'Summer Camp', 'GO NINJA'],
    ['gn_events', 'Events', 'GO NINJA'], ['gn_parties', 'Birthday Parties', 'GO NINJA'], ['gn_retail', 'Retail', 'GO NINJA'],
  ];
  function txCatLabel(id) {
    var row = TX_CATEGORIES.filter(function (c) { return c[0] === id; })[0];
    return row ? row[1] : id;
  }
  function txAllRows() {
    var src = window.LvlupQbo || window.CrmQboExport;
    if (!src || !src.QBO_SANDBOX_LINES) return [];
    var lines = typeof src.QBO_SANDBOX_LINES === 'function' ? src.QBO_SANDBOX_LINES() : src.QBO_SANDBOX_LINES;
    return Array.isArray(lines) ? lines : [];
  }
  function txNet(row) {
    return (row.grossCents || 0) - (row.refundCents || 0) - (row.creditCents || 0);
  }
  function txFiltered() {
    var from = ui.txFrom || '';
    var to = ui.txTo || '';
    var cat = ui.txCat || 'all';
    var method = ui.txMethod || 'all';
    return txAllRows().filter(function (row) {
      if (!inView(row.locationId)) return false;
      if (from && row.on < from) return false;
      if (to && row.on > to) return false;
      if (cat !== 'all' && row.categoryId !== cat) return false;
      if (method !== 'all' && (row.method || 'card') !== method) return false;
      return true;
    }).sort(function (a, b) { return a.on < b.on ? 1 : a.on > b.on ? -1 : 0; });
  }

  function txCategorySelect() {
    var sel = ui.txCat || 'all';
    function opt(v, label) { return '<option value="' + esc(v) + '"' + (sel === v ? ' selected' : '') + '>' + esc(label) + '</option>'; }
    var byBrand = { LVLUP: [], 'GO NINJA': [] };
    TX_CATEGORIES.forEach(function (c) { byBrand[c[2]].push(c); });
    function group(brand) {
      return '<optgroup label="' + esc(brand === 'LVLUP' ? 'LVLUP' : 'Go Ninja') + '">' +
        byBrand[brand].map(function (c) { return opt(c[0], c[1]); }).join('') + '</optgroup>';
    }
    return '<select id="tx-cat">' + opt('all', 'All categories') + group('LVLUP') + group('GO NINJA') + '</select>';
  }

  function transactionsView() {
    var rows = txFiltered();
    var total = rows.reduce(function (sum, r) { return sum + txNet(r); }, 0);
    var method = ui.txMethod || 'all';
    function methodOpt(v, label) { return '<option value="' + esc(v) + '"' + (method === v ? ' selected' : '') + '>' + esc(label) + '</option>'; }
    var scopeName = (store.schoolScope || 'all') === 'all' ? 'All schools' : uiLib.school(store.schoolScope).name;
    var filterBar = '<div class="card tx-filters"><div class="tx-filter-grid">' +
      '<label>From<input id="tx-from" type="date" value="' + esc(ui.txFrom || '') + '"></label>' +
      '<label>To<input id="tx-to" type="date" value="' + esc(ui.txTo || '') + '"></label>' +
      '<label>Category' + txCategorySelect() + '</label>' +
      '<label>Method<select id="tx-method">' + methodOpt('all', 'All methods') + methodOpt('card', 'Card') + methodOpt('cash', 'Cash') + methodOpt('check', 'Check') + '</select></label>' +
      '</div><div class="tx-filter-actions"><button type="button" class="big primary" data-act="tx-filter">Apply filters</button>' +
      '<button type="button" class="chip" data-act="tx-quick" data-range="nov">November</button>' +
      '<button type="button" class="chip" data-act="tx-quick" data-range="all">All dates</button>' +
      '<button type="button" class="textbtn" data-act="tx-clear">Clear</button></div></div>';
    var summary = '<div class="tx-summary"><div><span class="meta">' + rows.length + (rows.length === 1 ? ' transaction' : ' transactions') + ' · ' + esc(scopeName) + '</span></div>' +
      '<div class="tx-sum-total"><span class="meta">Net total</span><strong class="tabular">' + esc(uiLib.money(total)) + '</strong></div></div>';
    var list = rows.length ? '<div class="tx-table" role="table" aria-label="Transactions">' +
      '<div class="tx-row tx-head" role="row"><span role="columnheader">Date</span><span role="columnheader">Description</span><span role="columnheader">Category</span><span role="columnheader">School</span><span role="columnheader">Method</span><span role="columnheader" class="tx-amt-h">Amount</span></div>' +
      rows.map(function (r) {
        var net = txNet(r);
        var isRefund = net < 0 || (r.refundCents || 0) > 0;
        var school = uiLib.school(r.locationId);
        return '<div class="tx-row" role="row">' +
          '<span class="tabular" data-label="Date">' + esc(r.on) + '</span>' +
          '<span data-label="Description">' + esc(r.memo || '') + (r.creditCents ? ' <span class="tx-tag">credit ' + esc(uiLib.money(r.creditCents)) + '</span>' : '') + '</span>' +
          '<span data-label="Category"><span class="tx-cat-chip">' + esc(txCatLabel(r.categoryId)) + '</span></span>' +
          '<span data-label="School">' + esc((school && school.name) || r.locationId) + '</span>' +
          '<span data-label="Method" class="tx-method">' + esc(r.method || 'card') + '</span>' +
          '<span class="tabular tx-amt' + (isRefund ? ' tx-neg' : '') + '" data-label="Amount">' + esc(uiLib.money(net)) + '</span>' +
          '<span data-label="Refund">' + (window.CrmRefundDesk && (r.grossCents || 0) > 0
            ? window.CrmRefundDesk.button({
              id: r.id,
              label: r.memo || 'Payment',
              originalCents: r.grossCents,
              refundedCents: r.refundCents || 0,
              transId: '800' + String(r.id || '').replace(/\D/g, '').slice(0, 8) || '1001',
              invoice: r.id,
              locationId: r.locationId,
              memberId: '',
              cardBrand: 'Visa',
              last4: '4242',
            }, esc)
            : '') + '</span>' +
          '</div>';
      }).join('') + '</div>'
      : '<p class="quiet">No transactions match these filters.</p>';
    return '<h1>Transactions</h1>' + uiLib.liveNote(ui.liveNote) +
      '<p class="lede">Every charge, refund, and credit. Filter by date, category, method, or the school in the header. Sample rows — nothing here charges or posts.</p>' +
      (window.CrmRefundDesk ? window.CrmRefundDesk.dialog({ esc: esc, money: uiLib.money }) : '') +
      filterBar + summary + list;
  }

  /* ---------------------------------------------------------------------- *
   * Payroll — record / calculate / export only. It NEVER pays anyone and has
   * no payout rail. Backend: GET/PUT /v1/payroll/rates, GET/POST
   * /v1/payroll/run, GET /v1/payroll/run.csv (admin/finance, PAYROLL_ENABLED
   * gates only the writes). This preview computes straight-time gross from a
   * sample timesheet; a live finance sign-in would read the real run.
   * ---------------------------------------------------------------------- */

  // Sample staff with a current hourly rate (cents) and worked hours for the demo
  // period. Deterministic; no real pay data. Hours are a plausible fortnight.
  var SAMPLE_PAY_STAFF = [
    { staffId: 'pay-bryan', name: 'Bryan Goad', locationId: 'waunakee', rateCents: 2400, hours: 68.5 },
    { staffId: 'pay-sue', name: 'Sue Kondratowicz', locationId: 'waunakee', rateCents: 1850, hours: 54.0 },
    { staffId: 'pay-ash', name: 'Ash Mouille', locationId: 'eastmad', rateCents: 2250, hours: 61.25 },
    { staffId: 'pay-joey', name: 'Joey Zaworski', locationId: 'verona', rateCents: 2300, hours: 58.75 },
    { staffId: 'pay-cat', name: 'Cat Trevino', locationId: 'verona', rateCents: 1800, hours: 32.5 },
    { staffId: 'pay-erika', name: 'Erika Weiss', locationId: 'deforest', rateCents: 1800, hours: 40.0 },
    { staffId: 'pay-miranda', name: 'Miranda Smith', locationId: 'goninjaW', rateCents: 2100, hours: 46.5 },
  ];

  function payRateCents(row) {
    var draft = ui.payRateDraft[row.staffId];
    if (draft != null && draft !== '' && !Number.isNaN(Number(draft))) return Math.round(Number(draft) * 100);
    return row.rateCents;
  }

  function payScopeStaff() {
    var loc = ui.payLocation || 'all';
    return SAMPLE_PAY_STAFF.filter(function (row) {
      if (loc !== 'all' && row.locationId !== loc) return false;
      return inView(row.locationId);
    });
  }

  function payLocOptions() {
    var opts = [['all', 'All schools']].concat((data.schools || []).filter(function (s) {
      return inView(s.id);
    }).map(function (s) { return [s.id, s.name]; }));
    return '<select id="pay-location">' + opts.map(function (o) {
      return '<option value="' + esc(o[0]) + '"' + ((ui.payLocation || 'all') === o[0] ? ' selected' : '') + '>' + esc(o[1]) + '</option>';
    }).join('') + '</select>';
  }

  function payComputeRun() {
    var staff = payScopeStaff();
    var lines = staff.map(function (row) {
      var rate = payRateCents(row);
      return {
        staffId: row.staffId, staffName: row.name, locationId: row.locationId,
        workedHours: row.hours, hourlyRateCents: rate,
        grossCents: Math.round((row.hours) * rate),
      };
    });
    var totals = {
      staffCount: lines.length,
      workedHours: lines.reduce(function (s, l) { return s + l.workedHours; }, 0),
      grossCents: lines.reduce(function (s, l) { return s + l.grossCents; }, 0),
    };
    return { lines: lines, totals: totals, from: ui.payFrom, to: ui.payTo, locationId: ui.payLocation };
  }

  function payrollCsv(run) {
    var header = 'Staff,Staff ID,Worked Hours,Hourly Rate,Gross Pay';
    var lines = run.lines.map(function (l) {
      return [l.staffName, l.staffId, l.workedHours.toFixed(2), (l.hourlyRateCents / 100).toFixed(2), (l.grossCents / 100).toFixed(2)].map(csvEscape).join(',');
    });
    lines.push(['TOTAL', '', run.totals.workedHours.toFixed(2), '', (run.totals.grossCents / 100).toFixed(2)].map(csvEscape).join(','));
    return [header].concat(lines).join('\n') + '\n';
  }

  function payrollView() {
    var staff = payScopeStaff();
    var rateRows = staff.map(function (row) {
      var rate = payRateCents(row);
      return '<div class="pay-rate-row"><div class="pay-rate-who"><strong>' + esc(row.name) + '</strong>' +
        '<span class="meta">' + esc(uiLib.school(row.locationId).name) + '</span></div>' +
        '<label class="pay-rate-field">Hourly rate ($)<input inputmode="decimal" class="pay-rate-input" data-id="' + esc(row.staffId) + '" value="' + esc((rate / 100).toFixed(2)) + '"></label>' +
        '<button type="button" class="ghost pay-rate-save" data-act="pay-rate-save" data-id="' + esc(row.staffId) + '">Save rate</button>' +
        '</div>';
    }).join('');

    var run = ui.payRun;
    var runCard = '';
    if (run) {
      var body = run.lines.length
        ? '<div class="pay-table" role="table" aria-label="Payroll run">' +
          '<div class="pay-row pay-head" role="row"><span role="columnheader">Staff</span><span role="columnheader">Hours</span><span role="columnheader">Rate</span><span role="columnheader">Gross</span></div>' +
          run.lines.map(function (l) {
            return '<div class="pay-row" role="row"><span data-label="Staff"><strong>' + esc(l.staffName) + '</strong><span class="meta">' + esc(uiLib.school(l.locationId).name) + '</span></span>' +
              '<span class="tabular" data-label="Hours">' + l.workedHours.toFixed(2) + '</span>' +
              '<span class="tabular" data-label="Rate">' + esc(uiLib.money(l.hourlyRateCents)) + '/hr</span>' +
              '<span class="tabular" data-label="Gross">' + esc(uiLib.money(l.grossCents)) + '</span></div>';
          }).join('') +
          '<div class="pay-row pay-total" role="row"><span data-label="Staff">' + run.totals.staffCount + ' staff</span>' +
          '<span class="tabular" data-label="Hours">' + run.totals.workedHours.toFixed(2) + '</span>' +
          '<span class="tabular" data-label="Rate">Total gross</span>' +
          '<span class="tabular" data-label="Gross"><strong>' + esc(uiLib.money(run.totals.grossCents)) + '</strong></span></div>' +
          '</div>' +
          '<div class="pipe-actions"><button type="button" class="big" data-act="pay-csv">Download CSV</button></div>'
        : '<p class="quiet">No staff with hours in this range and scope.</p>';
      runCard = '<section class="card pay-run-result"><div class="split"><h2>Run · ' + esc(run.from || '—') + ' to ' + esc(run.to || '—') + '</h2>' +
        '<span class="badge">' + esc(run.locationId === 'all' || !run.locationId ? 'All schools' : uiLib.school(run.locationId).name) + '</span></div>' +
        '<p class="meta">Straight-time gross (hours × rate). No overtime multiplier. This is a calculation and export only — <strong>no one is paid</strong>.</p>' +
        body + '</section>';
    }

    return '<h1>Payroll</h1>' +
      '<p class="lede">Hourly rates, a pay-period calculation, and a CSV export. Finance &amp; admin only. This <strong>records and calculates</strong> pay — it never pays anyone and has no payout rail.</p>' +
      '<div class="note">Gated off (<code>PAYROLL_ENABLED=0</code>) for writes. Rates and runs here are a sample timesheet; a finance sign-in would read the live run. Nothing is paid, charged, or settled.</div>' +
      '<section class="card pay-rates"><h2>Hourly rates</h2>' +
      '<p class="meta">Effective today. Saving is a preview while the flag is off.</p>' +
      '<div class="pay-rate-list">' + (rateRows || '<p class="quiet">No staff in this scope.</p>') + '</div></section>' +
      '<section class="card pay-run"><h2>Run a pay period</h2>' +
      '<div class="pay-run-form"><label>From<input id="pay-from" type="date" value="' + esc(ui.payFrom || payBounds(store.today).start) + '"></label>' +
      '<label>To<input id="pay-to" type="date" value="' + esc(ui.payTo || payBounds(store.today).end) + '"></label>' +
      '<label>School' + payLocOptions() + '</label></div>' +
      '<button type="button" class="big primary" data-act="pay-run">Calculate period</button></section>' +
      runCard;
  }

  function growthApi() { return window.LvlupGrowth; }

  function storedSpendRows() {
    var bag = {};
    try { bag = JSON.parse(localStorage.getItem('lvlupGrowthSpendV1') || '{}'); } catch (err) { bag = {}; }
    return Object.keys(bag).map(function (key) {
      var parts = key.split('|');
      return { locationId: parts[0], month: parts[1], channel: parts[2], amountCents: Number(bag[key]) };
    }).filter(function (row) { return row.locationId && row.month && row.channel && Number.isInteger(row.amountCents); });
  }

  function growthCells() {
    var api = growthApi();
    if (!api) return [];
    if (uiLib.dataMode() === 'live' && ui.growthCells && ui.growthCells.length) return ui.growthCells;
    return api.cellsWithSpend(storedSpendRows());
  }

  function metricsScope() {
    return ui.listScope || 'all';
  }

  function spendSchoolId() {
    var scope = metricsScope();
    if (scope && scope !== 'all' && scope !== 'lvlup' && scope !== 'goninja') return scope;
    return ui.spendSchool || schoolId() || 'waunakee';
  }

  // ---------------------------------------------------------------------------
  // Student map (People → Map). Shows where members live, aggregated by postal code,
  // with each school pinned. Read-only: GET /v1/geo/students returns counts only (no
  // addresses). Preview synthesizes a plausible spread from the sample roster. A school
  // chip toggles that school off the map, client-side.
  // ---------------------------------------------------------------------------
  function geoLive() {
    return uiLib.dataMode() === 'live' && uiLib.token();
  }
  function loadGeoLive() {
    if (!geoLive() || ui.geoLoaded) return;
    ui.geoLoaded = true;
    uiLib.api('/v1/geo/students').then(function (res) {
      if (res.ok && res.body) ui.geoAgg = res.body;
      else ui.geoError = res.status === 403 ? 'Your login cannot open the map.' : 'The map did not load.';
      render();
    });
  }
  // Deterministic preview postals near each school, so clusters form for the demo.
  var GEO_PREVIEW_RINGS = {
    waunakee: ['53597', '53597', '53532', '53562', '53529', '53598'],
    eastmad: ['53704', '53714', '53716', '53718', '53704', '53527'],
    verona: ['53593', '53593', '53711', '53719', '53562'],
    deforest: ['53532', '53598', '53590', '53597'],
    goninjaW: ['53597', '53562', '53532'],
    goninjaV: ['53593', '53719', '53711'],
  };
  function buildPreviewGeoAgg() {
    if (!window.CrmSampleRoster || !window.CrmGeoMap) return { points: [], total: 0, located: 0, offMap: 0 };
    var members = window.CrmSampleRoster.members().map(function (m, i) {
      var ring = GEO_PREVIEW_RINGS[m.school] || ['53703'];
      return { school: m.school, postal: ring[i % ring.length] };
    });
    return window.CrmGeoMap.buildAgg(members);
  }
  function geoFilterAgg(agg) {
    // Drop hidden schools from each postal's bySchool, recompute counts, drop empties.
    var hidden = ui.geoHidden || {};
    var points = (agg.points || []).map(function (p) {
      var bySchool = {}, count = 0;
      Object.keys(p.bySchool || {}).forEach(function (s) { if (!hidden[s]) { bySchool[s] = p.bySchool[s]; count += p.bySchool[s]; } });
      return { postal: p.postal, count: count, bySchool: bySchool };
    }).filter(function (p) { return p.count > 0; });
    return { points: points, total: agg.total, located: agg.located, offMap: agg.offMap, unlocated: agg.unlocated };
  }
  function studentMapView() {
    if (!window.CrmGeoMap || !window.CrmGeoCentroids) {
      return '<h1>Student map</h1><p class="lede">The map is not in this preview.</p>';
    }
    var live = geoLive();
    if (live) loadGeoLive();
    var baseAgg = live
      ? (ui.geoAgg ? window.CrmGeoMap.aggFromApi(ui.geoAgg) : null)
      : buildPreviewGeoAgg();
    if (!baseAgg) return '<h1>Student map</h1>' + (ui.geoError ? tryAgainHtml(ui.geoError, 'retry-map') : '<p class="lede">Loading the map…</p>');

    // Which schools appear in the data (plus any the actor scopes to).
    var present = {};
    (baseAgg.points || []).forEach(function (p) { Object.keys(p.bySchool || {}).forEach(function (s) { present[s] = true; }); });
    var schoolIds = Object.keys(present);
    if (!schoolIds.length) schoolIds = Object.keys(window.CrmGeoCentroids.SCHOOLS);

    var agg = geoFilterAgg(baseAgg);
    var visibleSchools = schoolIds.filter(function (s) { return !(ui.geoHidden || {})[s]; });

    var chips = schoolIds.map(function (s) {
      var sc = window.CrmGeoCentroids.school(s);
      var on = !(ui.geoHidden || {})[s];
      return '<button type="button" class="chip geo-chip' + (on ? ' on' : '') + '" data-act="geo-toggle" data-school="' + esc(s) + '">' +
        '<span class="geo-dot" style="background:' + window.CrmGeoMap.schoolColor(s) + '"></span>' + esc(sc ? sc.name : s) + '</button>';
    }).join('');

    var unlocated = baseAgg.unlocated != null ? baseAgg.unlocated : baseAgg.offMap || 0;
    var summary = '<p class="meta">' + agg.located + ' of ' + baseAgg.total + ' students placed by home postal code' +
      (unlocated ? ' · ' + unlocated + ' with no postal code we can place' : '') +
      (baseAgg.offMap && baseAgg.offMap !== unlocated ? '' : '') + '.</p>';

    return '<h1>Student map</h1>' +
      '<p class="lede">Where your students live, grouped by postal code. Schools are pinned; bubble size is how many students live in that area.</p>' +
      '<div class="geo-chips">' + chips + '</div>' +
      '<div class="geo-wrap">' + window.CrmGeoMap.svg(agg, { schools: visibleSchools }) + '</div>' +
      summary +
      '<p class="meta">' + (live
        ? 'The map uses postal codes only. It never shows a home address.'
        : 'Preview — a sample spread on this device. Connect live data to map your real roster.') + '</p>';
  }

  // ---------------------------------------------------------------------------
  // Conversion funnel (People → Funnel). Read-only lead → trial → member report with
  // stage rates and a per-source breakdown. Live: GET /v1/reports/funnel. Preview: a
  // sample funnel on this device. Reads only; writes nothing, charges nothing.
  // ---------------------------------------------------------------------------
  var FUNNEL_SAMPLE = {
    leads: 268, trials: 171, converted: 119,
    trialRate: 63.8, conversionRate: 69.6, overallRate: 44.4,
    bySource: [
      { source: 'website', leads: 120, trials: 86, converted: 64, trialRate: 71.7, conversionRate: 74.4, overallRate: 53.3 },
      { source: 'referral', leads: 64, trials: 48, converted: 37, trialRate: 75.0, conversionRate: 77.1, overallRate: 57.8 },
      { source: 'facebook', leads: 52, trials: 24, converted: 12, trialRate: 46.2, conversionRate: 50.0, overallRate: 23.1 },
      { source: 'walk-in', leads: 32, trials: 13, converted: 6, trialRate: 40.6, conversionRate: 46.2, overallRate: 18.8 },
    ],
    window: { from: null, to: null },
  };
  function funnelLive() { return uiLib.dataMode() === 'live' && uiLib.token(); }
  function loadFunnelLive() {
    if (!funnelLive() || ui.funnelLoaded) return;
    ui.funnelLoaded = true;
    uiLib.api('/v1/reports/funnel').then(function (res) {
      if (res.ok && res.body) ui.funnelData = res.body;
      else ui.funnelError = res.status === 403 ? 'Your login cannot open this report.' : 'This report did not load.';
      render();
    });
  }
  function funnelBar(label, value, max, tone) {
    var pct = max > 0 ? Math.round((value / max) * 100) : 0;
    return '<div class="funnel-row"><div class="split"><span>' + esc(label) + '</span><strong>' + value + '</strong></div>' +
      '<div class="funnel-bar"><span class="' + tone + '" style="width:' + Math.max(3, pct) + '%"></span></div></div>';
  }
  function conversionFunnelView() {
    var live = funnelLive();
    if (live) loadFunnelLive();
    var f = live ? ui.funnelData : FUNNEL_SAMPLE;
    if (!f) return '<h1>Conversion funnel</h1>' + (ui.funnelError ? tryAgainHtml(ui.funnelError, 'retry-funnel') : '<p class="lede">Loading…</p>');
    var max = Math.max(1, f.leads || 0);
    var rateChip = function (label, val) {
      return '<div class="funnel-stat"><div class="funnel-stat-num">' + (val || 0) + '%</div><div class="meta">' + esc(label) + '</div></div>';
    };
    var rows = (f.bySource || []).map(function (s) {
      return '<tr><td>' + esc(s.source) + '</td><td>' + s.leads + '</td><td>' + s.trials + '</td><td>' + s.converted + '</td>' +
        '<td>' + s.trialRate + '%</td><td>' + s.conversionRate + '%</td><td>' + s.overallRate + '%</td></tr>';
    }).join('');
    return '<h1>Conversion funnel</h1>' +
      '<p class="lede">How prospects move from a lead to a trial to a member.</p>' +
      '<div class="funnel-stats">' + rateChip('Lead → trial', f.trialRate) + rateChip('Trial → member', f.conversionRate) + rateChip('Lead → member', f.overallRate) + '</div>' +
      '<div class="card funnel-chart">' +
      funnelBar('Leads', f.leads || 0, max, 'f-lead') +
      funnelBar('Trials', f.trials || 0, max, 'f-trial') +
      funnelBar('Members', f.converted || 0, max, 'f-member') +
      '</div>' +
      '<h2>By source</h2>' +
      '<div class="funnel-table-wrap"><table class="funnel-table"><thead><tr><th>Source</th><th>Leads</th><th>Trials</th><th>Members</th><th>Trial %</th><th>Conv %</th><th>Overall %</th></tr></thead><tbody>' + rows + '</tbody></table></div>' +
      '<p class="meta">' + (live ? 'Live from your schools — a read-only report; nothing is changed.' : 'Preview — a sample funnel on this device. Connect live data for your real numbers.') + '</p>';
  }

  // ---------------------------------------------------------------------------
  // Belt-testing events (People → Testing events). Create a test, build a roster, mark
  // each student's next rank / score / paid / promoted, and see the belt-order report.
  // Backend: /v1/testing-events*. Writes gated by BELT_TESTING_ENABLED. Nothing charges.
  // ---------------------------------------------------------------------------
  var BT_SCHOOLS = [['waunakee', 'Waunakee'], ['eastmad', 'East Madison'], ['verona', 'Verona'], ['deforest', 'DeForest'], ['goninjaW', 'Go Ninja Waunakee'], ['goninjaV', 'Go Ninja Verona']];
  var BT_SAMPLE_EVENT = {
    event: { id: 'sample', name: 'Spring belt test', testOn: '2026-06-20', locationId: 'waunakee', priceCents: 4000, status: 'planned' },
    roster: [
      { id: 'r1', name: 'Ada Nguyen', rankName: 'White', nextRank: 'Orange', age: 6, missingDob: false, blackBelt: false, sheet: 'color', status: 'registered', paid: true, promoted: false },
      { id: 'r2', name: 'Ben Ortiz', rankName: 'White', nextRank: 'Orange', age: 9, missingDob: false, blackBelt: false, sheet: 'color', status: 'registered', paid: false, promoted: false },
      { id: 'r3', name: 'Noa Kim', rankName: 'Yellow', nextRank: 'Camo - Recommended', age: null, missingDob: true, blackBelt: false, sheet: 'color', status: 'registered', paid: true, promoted: false },
    ],
  };
  function btLive() { return uiLib.dataMode() === 'live' && uiLib.token(); }
  function loadBtEvents() {
    if (!btLive() || ui.btLoaded) return;
    ui.btLoaded = true;
    uiLib.api('/v1/testing-events').then(function (res) {
      if (res.ok && res.body && res.body.events) ui.btEvents = res.body.events;
      else ui.btError = 'Testing events did not load.';
      render();
    });
  }
  function openBtEvent(id) {
    if (!btLive()) { ui.btOpen = BT_SAMPLE_EVENT; render(); return; }
    uiLib.api('/v1/testing-events/' + encodeURIComponent(id)).then(function (res) {
      if (res.ok && res.body && res.body.event) { ui.btOpen = { event: res.body.event, roster: res.body.roster || [], canMessage: res.body.canMessage === true }; render(); }
      else toast('bad', 'That testing event did not open. Try again.');
    });
  }
  function btBeltOrder(roster) {
    var by = {};
    (roster || []).forEach(function (r) { if (r.status !== 'registered') return; var k = (r.nextRank || 'Unassigned'); by[k] = (by[k] || 0) + 1; });
    return Object.keys(by).map(function (k) { return { nextRank: k, count: by[k] }; }).sort(function (a, b) { return b.count - a.count; });
  }
  function btRosterMeta(r) {
    var bits = [];
    if (r.rankName) bits.push(r.rankName);
    if (r.nextRank) bits.push('Next ' + r.nextRank);
    if (r.age != null) bits.push('Age ' + r.age);
    else if (r.missingDob) bits.push('Age not on file');
    if (r.blackBelt) bits.push(r.passMark ? 'Black belt · pass ' + r.passMark + '/10' : 'Black belt');
    else if (r.sheet === 'color') bits.push('Color belt');
    if (r.status && r.status !== 'registered') bits.push(String(r.status).replace('_', ' '));
    return bits.join(' · ');
  }
  function openJudgeSheet() {
    ui.btSheet = true;
    var sheetApi = window.CrmJudgeSheet;
    if (!sheetApi) { render(); return; }
    if (!btLive()) {
      ui.btSheetModel = sheetApi.sample({ view: 'judge' });
      ui.btSheetModel.queue = sheetApi.readQueue().length;
      render();
      return;
    }
    ui.btSheetModel = null;
    render();
    uiLib.api('/v1/testing-events/' + encodeURIComponent(ui.btOpen.event.id) + '/score-sheet').then(function (res) {
      if (res.ok && res.body && res.body.sheet) {
        ui.btSheetModel = { view: 'judge', filter: '', confirmId: '', expandedId: '', queue: sheetApi.readQueue().length, drafts: {}, sheet: res.body.sheet };
        flushJudgeQueue();
      }
      render();
    });
  }
  function judgeMarkBody(row) {
    return {
      form: row.sheet === 'rubric' ? row.mine.form : null,
      weapons: row.sheet === 'rubric' ? row.mine.weapons : null,
      spar: row.sheet === 'rubric' ? row.mine.spar : null,
      topForm: !!row.mine.topForm,
      topWeapons: !!row.mine.topWeapons,
      topSparring: !!row.mine.topSparring,
      topAttitude: !!row.mine.topAttitude,
      note: row.mine.note || '',
    };
  }
  function saveJudgeTap(kind, row, extra) {
    var sheetApi = window.CrmJudgeSheet;
    if (!sheetApi || !ui.btOpen) return;
    if (!btLive()) {
      if (ui.btSheetModel) ui.btSheetModel.queue = sheetApi.readQueue().length;
      return;
    }
    var eventId = ui.btOpen.event.id;
    var item = null;
    if (kind === 'judge' && row) {
      item = { key: 'judge:' + row.id, method: 'PUT', path: '/v1/testing-events/' + encodeURIComponent(eventId) + '/registrations/' + encodeURIComponent(row.id) + '/judge', body: judgeMarkBody(row) };
    } else if (kind === 'outcome' && row) {
      item = { key: 'outcome:' + row.id, method: 'PATCH', path: '/v1/testing-events/' + encodeURIComponent(eventId) + '/registrations/' + encodeURIComponent(row.id), body: { status: row.status } };
    } else if (kind === 'official' && row && extra) {
      item = { key: 'official:' + row.id, method: 'POST', path: '/v1/testing-events/' + encodeURIComponent(eventId) + '/registrations/' + encodeURIComponent(row.id) + '/official', body: extra };
    } else if (kind === 'awards' && extra) {
      item = { key: 'award:' + extra.award + ':' + (extra.rankGroup || ''), method: 'PUT', path: '/v1/testing-events/' + encodeURIComponent(eventId) + '/awards', body: extra };
    }
    if (!item) return;
    uiLib.api(item.path, { method: item.method, body: item.body }).then(function (res) {
      if (res.offline) {
        ui.btSheetModel.queue = sheetApi.enqueue(item);
        toast('ok', 'Saved on this device. It will sync when the gym Wi-Fi returns.');
        render();
        return;
      }
      if (res.ok && res.body && res.body.disabled) {
        toast('ok', 'Score sheet editing is gated off. Nothing was saved.');
        return;
      }
      if (res.ok && res.body && res.body.sheet && ui.btSheetModel) {
        ui.btSheetModel.sheet = res.body.sheet;
        ui.btSheetModel.queue = sheetApi.readQueue().length;
        render();
        return;
      }
      if (!res.ok) toast('bad', (res.body && res.body.error && res.body.error.message) || 'Could not save that tap.');
    });
  }
  function flushJudgeQueue() {
    var sheetApi = window.CrmJudgeSheet;
    if (!sheetApi || !btLive() || ui.btFlushing) return;
    var rows = sheetApi.readQueue();
    if (!rows.length) return;
    ui.btFlushing = true;
    var item = rows[0];
    uiLib.api(item.path, { method: item.method, body: item.body }).then(function (res) {
      ui.btFlushing = false;
      if (res.offline) return;
      if (res.ok && !(res.body && res.body.disabled)) {
        sheetApi.writeQueue(rows.slice(1));
        if (ui.btSheetModel) ui.btSheetModel.queue = sheetApi.readQueue().length;
        flushJudgeQueue();
      }
    });
  }
  function onJudgeTap(el, act) {
    var sheetApi = window.CrmJudgeSheet;
    if (!sheetApi || !ui.btSheetModel) return;
    var id = el.getAttribute('data-id') || '';
    var tap = null;
    if (act === 'js-view') tap = { type: 'view', view: el.getAttribute('data-view') };
    else if (act === 'js-filter') tap = { type: 'filter', rankGroup: el.getAttribute('data-group') || '' };
    else if (act === 'js-award') tap = { type: 'award', id: id, award: el.getAttribute('data-award') };
    else if (act === 'js-score') tap = { type: 'score', id: id, part: el.getAttribute('data-part'), value: Number(el.getAttribute('data-value')) };
    else if (act === 'js-outcome') tap = { type: 'outcome', id: id, status: el.getAttribute('data-status') };
    else if (act === 'js-average') tap = { type: 'average', id: id };
    else if (act === 'js-override') tap = { type: 'override', id: id, part: el.getAttribute('data-part'), value: Number(el.getAttribute('data-value')) };
    else if (act === 'js-winner') tap = { type: 'winner', id: id, award: el.getAttribute('data-award') };
    else if (act === 'js-expand') tap = { type: 'expand', id: id };
    else if (act === 'js-promote') tap = { type: 'confirm', id: id };
    else if (act === 'js-promote-no') tap = { type: 'confirm-clear' };
    else if (act === 'js-promote-yes') {
      if (btLive()) { btPatch(id, { promoted: true }); return; }
      ui.btSheetModel = sheetApi.applyTap(ui.btSheetModel, { type: 'promoted', id: id });
      render();
      toast('ok', 'Promotion recorded on this card. The rank advance still runs through the rank engine.');
      return;
    }
    if (!tap) return;
    ui.btSheetModel = sheetApi.applyTap(ui.btSheetModel, tap);
    render();
    var row = (ui.btSheetModel.sheet.roster || []).filter(function (item) { return item.id === id; })[0];
    if (act === 'js-award' || act === 'js-score' || act === 'js-note') saveJudgeTap('judge', row);
    else if (act === 'js-outcome') saveJudgeTap('outcome', row);
    else if (act === 'js-average') saveJudgeTap('official', row, { mode: 'average' });
    else if (act === 'js-override' && row && row.official && row.official.mode === 'override') {
      saveJudgeTap('official', row, { mode: 'override', form: row.official.form, weapons: row.official.weapons, spar: row.official.spar });
    } else if (act === 'js-winner') {
      var group = ui.btSheetModel.filter || '';
      var award = el.getAttribute('data-award');
      var ids = (ui.btSheetModel.sheet.winners || []).filter(function (item) {
        return item.award === award && (item.rankGroup || '') === group;
      }).map(function (item) { return item.registrationId; });
      saveJudgeTap('awards', null, { award: award, rankGroup: group, registrationIds: ids });
    }
  }
  function judgeSheetPage() {
    var sheetApi = window.CrmJudgeSheet;
    if (!sheetApi) return '<p class="lede">Score sheet is not in this preview.</p>';
    if (!ui.btSheetModel) return '<button type="button" class="textbtn" data-act="js-back">‹ Testing event</button><p class="lede">Loading the score sheet…</p>';
    return sheetApi.render(ui.btSheetModel);
  }
  function promoteTestersPage() {
    var api = window.CrmPromoteTesters;
    if (!api) return '<p class="lede">Promote testers is not in this preview.</p>';
    if (!ui.btPromoteModel) return '<button type="button" class="textbtn" data-act="pt-back">‹ Testing event</button><p class="lede">Loading testers…</p>';
    return api.render(ui.btPromoteModel);
  }
  function openPromoteTesters() {
    ui.btPromote = true;
    ui.btSheet = false;
    var api = window.CrmPromoteTesters;
    if (!api) { render(); return; }
    if (!btLive()) {
      ui.btPromoteModel = api.sample();
      render();
      return;
    }
    ui.btPromoteModel = null;
    render();
    uiLib.api('/v1/testing-events/' + encodeURIComponent(ui.btOpen.event.id) + '/promotions').then(function (res) {
      if (res.ok && res.body && res.body.testers) ui.btPromoteModel = res.body;
      else toast('bad', 'The promotion review did not load.');
      render();
    });
  }
  function savePromoteDraft() {
    if (!btLive() || !ui.btOpen || !ui.btPromoteModel) return;
    uiLib.api('/v1/testing-events/' + encodeURIComponent(ui.btOpen.event.id) + '/promotions', {
      method: 'PUT',
      body: {
        tigerSession: ui.btPromoteModel.tigerSession === true,
        testers: (ui.btPromoteModel.testers || []).map(function (row) {
          return { memberId: row.memberId, outcome: row.outcome, testType: row.testType, newRankId: row.proposedRankId };
        }),
      },
    }).then(function (res) {
      if (res.ok && res.body && res.body.testers) { ui.btPromoteModel = res.body; render(); }
    });
  }
  function confirmPromoteTesters() {
    var api = window.CrmPromoteTesters;
    if (!api || !ui.btPromoteModel) return;
    if (!btLive()) {
      ui.btPromoteModel.batch = { id: 'sample', confirmedBy: 'Sample staff', confirmedAt: new Date().toISOString() };
      (ui.btPromoteModel.testers || []).forEach(function (row) { row.done = true; });
      render();
      toast('ok', 'Sample confirm. Live data writes the belts.');
      return;
    }
    ui.btPromoteModel.busy = true; render();
    uiLib.api('/v1/testing-events/' + encodeURIComponent(ui.btOpen.event.id) + '/promotions/confirm', {
      method: 'POST',
      body: {
        tigerSession: ui.btPromoteModel.tigerSession === true,
        testers: (ui.btPromoteModel.testers || []).map(function (row) {
          return { memberId: row.memberId, outcome: row.outcome, testType: row.testType, newRankId: row.proposedRankId };
        }),
      },
    }).then(function (res) {
      if (res.ok && res.body && res.body.disabled) toast('bad', 'Testing events are turned off, so nothing was saved.');
      else if (res.ok && res.body && res.body.testers) {
        ui.btPromoteModel = res.body;
        toast('ok', res.body.alreadyConfirmed ? 'This batch was already confirmed. Nobody was promoted again.' : 'Promotions confirmed.');
      } else toast('bad', (res.body && res.body.error && res.body.error.message) || 'Could not confirm promotions.');
      render();
    });
  }
  function undoPromoteTesters() {
    if (!btLive() || !ui.btOpen) { toast('ok', 'Undo is live-data only here.'); return; }
    uiLib.api('/v1/testing-events/' + encodeURIComponent(ui.btOpen.event.id) + '/promotions/undo', { method: 'POST', body: {} }).then(function (res) {
      if (res.ok && res.body && res.body.testers) { ui.btPromoteModel = res.body; toast('ok', 'Promotion batch taken back.'); }
      else toast('bad', (res.body && res.body.error && res.body.error.message) || 'Could not undo that batch.');
      render();
    });
  }
  function onPromoteTap(el, act) {
    var api = window.CrmPromoteTesters;
    if (!api || !ui.btPromoteModel) return;
    if (act === 'pt-back') { ui.btPromote = false; ui.btPromoteModel = null; ui.holdScroll = true; render(); return; }
    if (act === 'pt-confirm') { confirmPromoteTesters(); return; }
    if (act === 'pt-undo') { undoPromoteTesters(); return; }
    if (act === 'pt-double') ui.btPromoteModel = api.applyChange(ui.btPromoteModel, { type: 'double', memberId: el.getAttribute('data-id') });
    render();
    if (act === 'pt-double') savePromoteDraft();
  }
  function beltTestingView() {
    if (btLive()) loadBtEvents();
    if (ui.btOpen && ui.btSheet) return judgeSheetPage();
    if (ui.btOpen && ui.btPromote) return promoteTestersPage();
    if (ui.btOpen) {
      var ev = ui.btOpen.event, roster = ui.btOpen.roster || [];
      var order = btBeltOrder(roster);
      var rows = roster.length ? roster.map(function (r) {
        return '<div class="card bt-reg"><div class="split"><strong>' + esc(r.name) + '</strong>' +
          (r.promoted ? '<span class="badge ok">Promoted</span>' + (btLive() ? '<button type="button" class="chip" data-act="bt-undo" data-id="' + esc(r.id) + '">Take back</button>' : '') : '<button type="button" class="chip" data-act="bt-promote" data-id="' + esc(r.id) + '">Promote</button>') + '</div>' +
          (btRosterMeta(r) ? '<div class="meta">' + esc(btRosterMeta(r)) + '</div>' : '') +
          '<div class="bt-fields"><label>Next rank<input value="' + esc(r.nextRank || '') + '" data-act="bt-rank" data-id="' + esc(r.id) + '"></label>' +
          '<label class="bt-paid"><input type="checkbox"' + (r.paid ? ' checked' : '') + ' data-act="bt-paid" data-id="' + esc(r.id) + '"> Paid</label></div></div>';
      }).join('') : '<p class="quiet">No students on this roster yet.</p>';
      var orderHtml = order.length ? '<div class="bt-order">' + order.map(function (o) { return '<span class="badge">' + esc(o.nextRank) + ': ' + o.count + '</span>'; }).join('') + '</div>' : '';
      return '<button type="button" class="textbtn" data-act="bt-back">‹ All testing events</button>' +
        '<h1>' + esc(ev.name) + '</h1><p class="lede">' + esc(rules.prettyDate(ev.testOn)) + ' · ' + esc(uiLib.school(ev.locationId).name) + (ev.priceCents ? ' · ' + esc(uiLib.money(ev.priceCents)) : '') + '</p>' +
        '<button type="button" class="big primary" data-act="bt-sheet">Open score sheet</button>' +
        '<button type="button" class="big" data-act="bt-promote-open">Promote testers</button>' +
        '<h2>Belt order</h2>' + (orderHtml || '<p class="quiet">No ranks assigned yet.</p>') +
        '<h2>Roster</h2>' + (window.CrmEventMessages ? window.CrmEventMessages.barHtml(eventMessagesCtx(), btLive() && liveDesk() && ui.btOpen.canMessage, 'testing-events', ev.id, roster.length) : '') + rows +
        '<p class="meta">' + (btLive() ? 'Promote changes the student’s belt right away. Leave Next rank blank to use the next belt.' : 'Sample event. Connect live data to manage a real test.') + '</p>';
    }
    var events = btLive() ? (ui.btEvents || []) : [BT_SAMPLE_EVENT.event];
    var list = events.length ? events.map(function (e) {
      return '<button type="button" class="card bt-event" data-act="bt-open" data-id="' + esc(e.id) + '"><strong>' + esc(e.name) + '</strong><div class="meta">' + esc(rules.prettyDate(e.testOn)) + ' · ' + esc(uiLib.school(e.locationId).name) + ' · ' + esc(e.status) + '</div></button>';
    }).join('') : btLive() && ui.btError ? tryAgainHtml(ui.btError, 'retry-testing') : btLive() && !ui.btEvents ? '<p class="quiet">Loading…</p>' : '<p class="quiet">No testing events yet.</p>';
    var f = ui.btForm;
    var sel = '<select id="bt-school" data-act="bt-field" data-field="school">' + BT_SCHOOLS.map(function (s) { return '<option value="' + s[0] + '"' + (f.school === s[0] ? ' selected' : '') + '>' + esc(s[1]) + '</option>'; }).join('') + '</select>';
    return '<h1>Testing events</h1><p class="lede">Create a belt test, build the roster, score and promote, and pull a belt-order report.</p>' +
      '<div class="bt-list">' + list + '</div>' +
      '<div class="card"><h3>New testing event</h3>' +
      '<div class="bt-fields"><label>Name<input id="bt-name" value="' + esc(f.name) + '" data-act="bt-field" data-field="name"></label>' +
      '<label>Date<input id="bt-date" type="date" value="' + esc(f.testOn) + '" data-act="bt-field" data-field="testOn"></label>' +
      '<label>School' + sel + '</label></div>' +
      '<button type="button" class="big primary" data-act="bt-create"' + (ui.btBusy ? ' disabled' : '') + '>Create testing event</button>' +
      (btLive() ? '' : '<p class="meta">Practice only. Nothing is saved.</p>') + '</div>';
  }
  function createBtEvent() {
    if (ui.btBusy) return;
    var f = ui.btForm;
    if (!String(f.name).trim() || !String(f.testOn).trim()) { toast('bad', 'Add a name and a date.'); return; }
    if (!btLive()) { toast('ok', 'Testing events are live-data only (this preview shows a sample).'); return; }
    ui.btBusy = true; render();
    uiLib.api('/v1/testing-events', { method: 'POST', body: { name: f.name, testOn: f.testOn, locationId: f.school } }).then(function (res) {
      ui.btBusy = false;
      if (res.ok && res.body && res.body.disabled) toast('bad', 'Testing events are turned off, so nothing was saved. Ask an administrator.');
      else if (res.ok && res.body && res.body.event) { ui.btForm = { name: '', testOn: '', school: f.school }; ui.btLoaded = false; toast('ok', 'Testing event created.'); }
      else toast('bad', (res.body && res.body.error && res.body.error.message) || 'Could not create the event.');
      render();
    });
  }
  function btPatch(rid, patch) {
    if (!btLive() || !ui.btOpen) { toast('ok', 'Editing is live-data only here.'); return; }
    uiLib.api('/v1/testing-events/' + encodeURIComponent(ui.btOpen.event.id) + '/registrations/' + encodeURIComponent(rid), { method: 'PATCH', body: patch }).then(function (res) {
      if (res.ok && res.body && res.body.disabled) toast('bad', 'Testing events are turned off, so nothing was saved. Ask an administrator.');
      else if (res.ok && res.body && res.body.registration) {
        var award = res.body.award;
        if (award && award.already) toast('ok', 'Already moved up on this day, to ' + award.to + '. The belt did not change again.');
        else if (award) toast('ok', award.current ? 'Promoted to ' + award.to + '.' : award.to + ' was added to the belt history. A later belt is already on file.');
        else if (patch.promoted === false && res.body.beltKept) toast('bad', 'The Promoted mark is off, but the belt did not change. It was given on an event or the profile. Change it on the profile.');
        else if (patch.promoted === false) toast('ok', 'Promotion taken back. The belt is back to what it was.');
        else ui.toast = null;
        if (ui.btSheetModel && patch.promoted != null) {
          ui.btSheetModel.confirmId = '';
          (ui.btSheetModel.sheet.roster || []).forEach(function (row) { if (row.id === rid) row.promoted = res.body.registration.promoted; });
        }
        openBtEvent(ui.btOpen.event.id);
      }
      else toast('bad', (res.body && res.body.error && res.body.error.message) || 'Could not save.');
    });
  }

  function growth() {
    var view = window.LvlupGrowthView;
    if (!view) return '<h1>Growth &amp; Metrics</h1><p class="lede">Metrics are not in this preview.</p>';
    return view.page({
      month: ui.growthMonth,
      scope: metricsScope(),
      spendSchool: spendSchoolId(),
      spendError: ui.spendError,
      askText: ui.askText,
      askAnswer: ui.askAnswer,
      note: ui.growthNote || (uiLib.dataMode() === 'live' ? ui.liveNote : ''),
      cells: growthCells(),
      schoolScope: store.schoolScope || 'all',
      inView: inView,
      store: store,
      asOf: store.today,
      draft: ui.spendDraft,
    });
  }

  function saveSpend() {
    var api = growthApi();
    if (!api) return;
    var school = spendSchoolId();
    var month = ui.growthMonth;
    var rows = api.CHANNELS.map(function (channel) {
      var key = school + '|' + month + '|' + channel.id;
      var input = document.querySelector('.spend-input[data-key="' + key + '"]');
      var text = input ? input.value : (ui.spendDraft[key] != null ? ui.spendDraft[key] : '0');
      return { locationId: school, month: month, channel: channel.id, amountDollars: text };
    });
    var parsed;
    try { parsed = api.parseSpendInput({ rows: rows }); }
    catch (err) {
      ui.spendError = err && err.message ? err.message : 'Enter a dollar amount from 0 to 250000.';
      render();
      return;
    }
    var bag = {};
    try { bag = JSON.parse(localStorage.getItem('lvlupGrowthSpendV1') || '{}'); } catch (err) { bag = {}; }
    parsed.forEach(function (row) {
      bag[row.locationId + '|' + row.month + '|' + row.channel] = row.amountCents;
      delete ui.spendDraft[row.locationId + '|' + row.month + '|' + row.channel];
    });
    try { localStorage.setItem('lvlupGrowthSpendV1', JSON.stringify(bag)); } catch (err) { /* private mode */ }
    ui.spendError = '';
    if (uiLib.dataMode() === 'live' && uiLib.token()) {
      fetch(uiLib.apiBase() + '/v1/growth/spend', {
        method: 'PUT',
        headers: { authorization: 'Bearer ' + uiLib.token(), 'content-type': 'application/json' },
        body: JSON.stringify({ rows: parsed }),
      }).then(function (res) {
        return res.json().then(function (body) { return { ok: res.ok, body: body }; });
      }).then(function (res) {
        if (!res.ok) {
          ui.spendError = (res.body && res.body.error && res.body.error.message) || 'Could not save spend.';
          render();
          return;
        }
        toast('ok', res.body && res.body.database ? 'Spend saved in the sandbox. Nothing was charged.' : 'Spend saved on this iPad. The sandbox has no spend table yet.');
        pullGrowth();
      }).catch(function () {
        toast('ok', 'Spend saved on this iPad. The sandbox API did not answer.');
      });
      return;
    }
    toast('ok', 'Spend saved in this preview. Nothing was charged.');
  }

  function askGrowth(question) {
    var api = growthApi();
    var text = String(question || '').trim();
    ui.askText = text;
    ui.tab = 'people';
    ui.peopleView = 'metrics';
    if (!api) { ui.askAnswer = 'Growth figures are not in this preview.'; render(); return; }
    var local = api.answerGrowthQuestion(text, { scope: metricsScope(), month: ui.growthMonth, cells: growthCells() });
    ui.askAnswer = local.answer;
    if (local.month && api.GROWTH_MONTHS.indexOf(local.month) >= 0) ui.growthMonth = local.month;
    if (local.scope) {
      ui.listScope = local.scope;
      ui.growthScope = local.scope;
    }
    render();
    if (uiLib.dataMode() !== 'live' || !uiLib.token()) return;
    uiLib.api('/v1/growth/ask?q=' + encodeURIComponent(text) + '&scope=' + encodeURIComponent(ui.growthScope) + '&month=' + encodeURIComponent(ui.growthMonth)).then(function (res) {
      if (res.ok && res.body && res.body.answer) {
        ui.askAnswer = res.body.answer;
        render();
      }
    });
  }

  function pullGrowth() {
    if (uiLib.dataMode() !== 'live' || !uiLib.token()) {
      ui.growthCells = null;
      return;
    }
    uiLib.api('/v1/growth/summary?scope=all&month=' + encodeURIComponent(ui.growthMonth)).then(function (res) {
      if (res.ok && res.body && res.body.cells) {
        ui.growthCells = res.body.cells;
        ui.growthNote = res.body.fixture
          ? 'Sample studio figures. The sandbox has no monthly snapshot yet. Charges are off.'
          : 'Sandbox snapshots for the schools you can open. Charges are off.';
        render();
      } else if (res.status === 404) {
        ui.growthCells = null;
        ui.growthNote = 'Live sandbox is up. Attrition and CAC stay on this device until the next API deploy.';
        render();
      }
    });
  }

  function composeIcon() {
    return uiLib.icon('send');
  }

  function composeHeaderBtn() {
    if (!can('messaging')) return '';
    return '<button type="button" class="compose-header-btn" data-act="compose-open" aria-keyshortcuts="C">' +
      composeIcon() + '<span>New Message</span></button>';
  }

  function composeFab() {
    if (liveDesk()) return ''; // it covered names and buttons. The menu, a student, a class and Messages each have their own.
    if (!can('messaging')) return '';
    if (ui.tab === 'inbox' && (ui.inboxView === 'family' || ui.inboxView === 'history') && ui.center && ui.center.open) return ''; // it would cover the reply box
    if (ui.composeOpen) return '';
    return '<button type="button" class="compose-fab" data-act="compose-open" aria-label="Compose">' +
      composeIcon() + '<span>Compose</span></button>';
  }

  function memberComposeActions(who) {
    if (!who || !who.id || !can('messaging')) return '';
    return '<div class="profile-actions compose-shortcuts">' +
      '<button type="button" class="big" data-act="compose-member" data-id="' + esc(who.id) + '" data-channel="text">Text</button>' +
      '<button type="button" class="big" data-act="compose-member" data-id="' + esc(who.id) + '" data-channel="email">Email</button></div>';
  }

  function classComposeActions(cls) {
    if (!cls || !cls.id || !can('messaging')) return '';
    return '<div class="profile-actions compose-shortcuts">' +
      '<button type="button" class="big" data-act="compose-class" data-id="' + esc(cls.id) + '" data-channel="text">Text</button>' +
      '<button type="button" class="big" data-act="compose-class" data-id="' + esc(cls.id) + '" data-channel="email">Email</button></div>';
  }

  /** `tag` is "Lead" or "Trial" for a lead, so the chip says who it is. Kept only while leads can be messaged. */
  function basketAdd(id, name, tag) {
    if (!id) return;
    ui.basket = ui.basket || [];
    var have = false;
    ui.basket.forEach(function (b) { if (b.memberId === id) have = true; });
    if (have) return;
    if (tag && composeLeads()) ui.basket.push({ memberId: id, name: name || id, tag: tag });
    else ui.basket.push({ memberId: id, name: name || id });
  }

  function classRecipientRows(cls) {
    var seen = {};
    var rows = [];
    function add(id, name) {
      if (!id || seen[id]) return;
      seen[id] = true;
      rows.push({ memberId: id, name: name || id });
    }
    // Live rows become real recipients, so only people the server listed for the open class.
    if (liveDesk()) {
      if (ui.classOpen === cls.id) (ui.liveSessionRoster || []).forEach(function (row) {
        if (row.status !== 'waitlist') add(row.memberId, ((row.firstName || '') + ' ' + (row.lastName || '')).trim());
      });
      return rows;
    }
    (store.bookings || []).forEach(function (row) {
      if (row.classId !== cls.id || row.status === 'cancelled') return;
      var who = findPerson(row.personId);
      if (who && who.id) add(who.id, ((who.first || '') + ' ' + (who.last || '')).trim());
    });
    var pool = roster().filter(function (row) {
      return row && row.role !== 'parent' && row.school === cls.locationId;
    });
    var seed = 0;
    var i;
    for (i = 0; i < String(cls.id).length; i++) seed = (seed + String(cls.id).charCodeAt(i) * (i + 1)) % 997;
    for (i = 0; i < (Number(cls.booked) || 0); i++) {
      var label = rules.samplePersonName(seed + i);
      var hit = pool.filter(function (row) { return ((row.first || '') + ' ' + (row.last || '')) === label; })[0];
      if (hit) add(hit.id, label);
      else if (pool[i]) add(pool[i].id, ((pool[i].first || '') + ' ' + (pool[i].last || '')).trim());
    }
    return rows;
  }

  function openQuickCompose(opts) {
    if (!can('messaging')) { toast('bad', 'Your login cannot send messages.'); return; }
    opts = opts || {};
    captureMsgDraft();
    if (opts.channel) ui.audChannel = (opts.channel === 'sms' || opts.channel === 'text') ? 'sms' : 'email';
    else if (!ui.audChannel) ui.audChannel = 'sms';
    if (opts.replace) ui.basket = [];
    // Opened for somebody by name (Message on a lead's profile, Text or Email on a student's profile, a class
    // list): it writes to them, not to a number or address that was left typed in an earlier message.
    if (opts.lead || (opts.recipients && opts.recipients.length)) ui.msgTyped = null;
    ui.msgOnly = opts.only || null;
    (opts.recipients || []).forEach(function (row) { basketAdd(row.memberId || row.id, row.name, row.tag); });
    ui.composeOpen = true;
    ui.moreOpen = false;
    ui.cmdOpen = false;
    ui.classOpen = opts.keepClass ? ui.classOpen : '';
    ensureLiveMembers();
    render();
  }

  function closeQuickCompose() {
    captureMsgDraft();
    ui.composeOpen = false;
    render();
  }

  function openMessagesHub(view) {
    ui.tab = 'inbox';
    ui.inboxView = view || 'compose';
    ui.peopleView = 'members';
    ui.moreOpen = false;
    ui.drawer = '';
    ui.profileScreen = '';
    var hash = ui.inboxView === 'family' ? '#inbox' : (ui.inboxView === 'history' ? '#messages-history' : (ui.inboxView === 'system' ? '#messages-system' : (ui.inboxView === 'newsletters' ? '#newsletters' : '#messages')));
    go(hash);
    pullInbox();
    render();
  }

  function inbox() {
    if (!ui.inboxView) ui.inboxView = 'compose';
    if (ui.inboxView === 'compose' && !can('messaging')) ui.inboxView = 'history';
    var view = ui.inboxView;
    function tabBtn(id, label) {
      var on = view === id;
      return '<button type="button" class="chip' + (on ? ' on' : '') + '" role="tab" aria-selected="' + (on ? 'true' : 'false') + '" data-act="inbox-view" data-view="' + id + '">' + label + '</button>';
    }
    var subTabs = '<div class="chips inbox-subtabs" role="tablist" aria-label="Messages">' +
      tabBtn('history', 'All messages') +
      tabBtn('family', 'Conversations' + (center() ? countBadge(center().badge(ui)) : '')) +
      (can('messaging') ? tabBtn('compose', 'Compose') : '') +
      (window.CrmNewsletterStudio && window.CrmNewsletterStudio.on() ? tabBtn('newsletters', 'Newsletters') : '') +
      (pageReady('inbox', 'system') ? tabBtn('system', 'System emails') : '') +
      '</div>';
    if (view === 'newsletters') {
      return '<h1>Messages</h1>' + subTabs + (window.CrmNewsletterStudio ? window.CrmNewsletterStudio.html() : '');
    }
    if (view === 'compose') {
      return '<h1>Messages</h1>' + subTabs + (ui.composeOpen ? '<p class="lede">Quick Compose is open. Close it to keep writing here.</p>' : composeFormHtml('page')) + (window.CrmTools ? window.CrmTools.newsletterHtml() : '');
    }
    if (view === 'history') {
      return '<h1>Messages</h1>' + subTabs + (center() ? center().logHtml(centerCtx()) : historyBlocked() || historyView());
    }
    if (view === 'system') {
      var school = schoolId();
      return '<h1>Messages</h1>' + subTabs +
        '<p class="lede">These switches stay in this preview. Turning one on does not send mail.</p>' +
        '<h2>System emails · ' + esc(uiLib.school(school).name) + '</h2>' + schoolChips() +
        previewRows('emailCodes').map(function (row) {
          var on = emailOn(school, row.code);
          return '<button type="button" class="rowbtn email-row" data-act="email" data-code="' + esc(row.code) + '"><span>' + esc(row.name) + '</span><span class="meta">' + (on ? 'On' : 'Off') + ' · tap to switch</span></button>';
        }).join('') +
        '<button type="button" class="textbtn" data-act="connect">Sandbox connection</button>';
    }
    if (center()) {
      // Messages from the member app sit in their own list. Most schools have none.
      var appRows = ui.thread || (ui.liveThreads || []).some(function (row) { return inView(row.location_id); });
      if (ui.thread) return '<h1>Messages</h1>' + subTabs + liveThreadHtml();
      return '<h1>Messages</h1>' + subTabs + center().listHtml(centerCtx()) + (appRows && !(ui.center && ui.center.open) ? '<h2>From the member app</h2>' + liveInboxHtml() : '');
    }
    if (liveDesk()) return '<h1>Messages</h1>' + subTabs + historyBlocked();
    var changed = false;
    store.messages.forEach(function (row) {
      if (row.author === 'family' && !row.readByStaff) { row.readByStaff = true; changed = true; }
    });
    if (changed) save();
    return '<h1>Messages</h1>' + subTabs + '<p class="lede">Reply to a family. In this practice studio, Send reply stays on this device. It does not email or text anyone.</p>' +
      store.messages.map(function (row) {
        var label = row.author === 'studio' ? 'Studio' : 'Family';
        var read = row.author === 'studio' ? (row.readByFamily ? 'Read by the family' : 'Not read yet') : 'Read';
        return '<div class="card"><strong>' + esc(label) + '</strong><p>' + esc(row.body) + '</p><div class="meta">' + esc(read) + '</div></div>';
      }).join('') +
      '<div class="family-compose"><label>Reply<textarea id="staff-draft">' + esc(ui.draft) + '</textarea></label>' +
      composeToolsHtml('staff-draft', true) +
      '<div class="chips">' + previewRows('templates').map(function (row) {
        return '<button type="button" class="chip" data-act="template" data-id="' + esc(row.id) + '">' + esc(row.name) + '</button>';
      }).join('') + '</div>' +
      '<button type="button" class="big primary" data-act="reply">Send reply</button></div>';
  }

  /** The live desk never falls back to sample messages. */
  function historyBlocked() {
    return liveDesk() ? '<p class="lede">Sign in to read messages.</p>' : '';
  }

  /** True when the live API can really deliver a staff message on this channel. */
  function canSendLive(channel) {
    return liveDesk() && liveSignedIn() && !!window.CrmMessageSend && ui.liveChannels.indexOf(channel) >= 0;
  }

  /* Family inbox on the live desk: real threads only, never the sample ones. */
  function pullThreads() {
    if (!liveDesk() || !liveSignedIn()) return;
    uiLib.api('/v1/messages/threads' + sideQuery().map(function (one) { return '?' + one; }).join('')).then(function (res) {
      if (res.ok && res.body && Array.isArray(res.body.threads)) {
        ui.liveThreads = res.body.threads;
        ui.liveThreadsError = '';
      } else {
        ui.liveThreadsError = res.offline ? 'The CRM did not answer.' : 'The family inbox could not be loaded.';
      }
      ui.holdScroll = true;
      render();
    });
  }

  function openThread(id) {
    ui.draft = '';
    if (ui.epHeld) delete ui.epHeld.draft;
    ui.msgDraft = (ui.msgDraft || 0) + 1;
    ui.thread = { id: id, messages: null, error: '', draft: 'thread-' + ui.msgDraft };
    render();
    uiLib.api('/v1/messages/threads/' + encodeURIComponent(id)).then(function (res) {
      if (!ui.thread || ui.thread.id !== id) return;
      if (res.ok && res.body && res.body.thread) {
        ui.thread.messages = res.body.messages || [];
        ui.thread.destinations = res.body.destinations || null;
      }
      else ui.thread.error = 'That conversation could not be loaded.';
      render();
      if (!res.ok) return;
      uiLib.api('/v1/messages/threads/' + encodeURIComponent(id) + '/read', { method: 'POST', body: {} }).then(function (done) {
        (ui.liveThreads || []).forEach(function (row) { if (done.ok && row.id === id) row.staff_unread_count = 0; });
      });
    });
  }

  function liveThreadRow() {
    var id = ui.thread && ui.thread.id;
    return (ui.liveThreads || []).filter(function (row) { return row.id === id; })[0] || null;
  }

  function liveInboxHtml() {
    if (!liveSignedIn()) return '<p class="lede">Sign in to read family messages.</p>';
    if (ui.thread) return liveThreadHtml();
    if (ui.liveThreadsError) return '<div class="card"><p>' + esc(ui.liveThreadsError) + '</p><button type="button" class="big" data-act="threads-retry">Retry</button></div>';
    if (!ui.liveThreads) return '<p class="quiet">Loading family messages…</p>';
    var rows = ui.liveThreads.filter(function (row) { return inView(row.location_id); });
    if (!rows.length) return '';
    return '<p class="lede">Messages families sent from the member app.</p><div class="stack">' + rows.map(function (row) {
      var unread = Number(row.staff_unread_count) || 0;
      return '<button type="button" class="rowbtn" data-act="thread-open" data-id="' + esc(row.id) + '"><span><strong>' + esc(row.family_name || 'Family') + '</strong>' +
        '<span class="meta">' + esc(row.subject + ' · ' + uiLib.school(row.location_id).name) + '</span></span>' +
        '<span class="meta">' + (unread ? esc(unread + ' new') : esc(histWhen(row.last_message_at || row.created_at))) + '</span></button>';
    }).join('') + '</div>';
  }

  /** Message words, with the pictures of an email in them. `message` is the sent message they belong to. */
  function wordsHtml(text, message) { return window.CrmEmailPictures ? window.CrmEmailPictures.html(text, message) : esc(text); }
  /** The words for the chosen channel. A text has no pictures, so they wait until Email is chosen again. */
  function wordsFor(key, isText) { return window.CrmEmailPictures ? window.CrmEmailPictures.forChannel(ui, key, isText) : ui[key] || ''; }
  function leftOutHtml(key) { return window.CrmEmailPictures ? window.CrmEmailPictures.leftOut(ui, key) : ''; }
  /** The message being written is gone. A picture of it that is still on its way, or that waits for Email, does not come into the next one. */
  function newMessage() {
    ui.msgBody = ''; ui.msgSubject = '';
    ui.msgDraft = (ui.msgDraft || 0) + 1;
    if (ui.epHeld) delete ui.epHeld.msgBody;
  }
  function pictureWait() {
    var wait = !!window.CrmEmailPictures && window.CrmEmailPictures.busy();
    if (wait) toast('bad', window.CrmEmailPictures.WAIT);
    return wait;
  }

  function liveThreadHtml() {
    var row = liveThreadRow() || {};
    var head = '<button type="button" class="textbtn" data-act="thread-close">‹ All conversations</button><h2>' + esc(row.family_name || 'Family') + '</h2><p class="meta">' + esc(row.subject || '') + '</p>';
    if (ui.thread.error) return head + '<p class="compose-warn">' + esc(ui.thread.error) + '</p>';
    if (!ui.thread.messages) return head + '<p class="quiet">Loading…</p>';
    var list = ui.thread.messages.map(function (msg) {
      return '<div class="card"><strong>' + (msg.sender_type === 'family' ? 'Family' : 'Studio') + '</strong><p>' + (msg.pictured ? wordsHtml(msg.pictured, 'msg_' + msg.id) : esc(msg.body)) + '</p><div class="meta">' + esc(histWhen(msg.created_at)) + '</div></div>';
    }).join('');
    if (row.status && row.status !== 'open') return head + list + '<p class="meta">This conversation is archived.</p>';
    var channel = ui.replyChannel === 'email' ? 'email' : 'sms';
    var on = canSendLive(channel);
    function chip(id, label) {
      return '<button type="button" class="chip' + (channel === id ? ' on' : '') + '" data-act="reply-channel" data-channel="' + id + '" aria-pressed="' + (channel === id) + '">' + label + '</button>';
    }
    return head + list +
      '<div class="family-compose"><div class="chips" role="group" aria-label="Send the reply by">' + chip('sms', 'Text (SMS)') + chip('email', 'Email') + '</div>' +
      '<label>Reply<textarea id="staff-draft"' + (channel === 'sms' ? '' : ' data-pictures="' + esc(ui.thread.draft) + '"') + ' maxlength="' + (channel === 'sms' ? 480 : 4000) + '">' + esc(wordsFor('draft', channel === 'sms')) + '</textarea></label>' + leftOutHtml('draft') +
      composeToolsHtml('staff-draft', true) +
      '<button type="button" class="big primary" data-act="reply"' + (!on || ui.replyBusy ? ' disabled' : '') + '>' +
      (ui.replyBusy ? 'Sending…' : (channel === 'sms' ? 'Text this reply' : 'Email this reply')) + '</button>' +
      '<p class="meta">' + (on ? replyDestinationText(channel) : (channel === 'sms' ? 'Texting' : 'Email') + ' is not available on the live CRM yet. Nothing can be sent.') + '</p></div>';
  }

  function replyDestinationText(channel) {
    var rows = ui.thread && ui.thread.destinations && ui.thread.destinations[channel];
    if (!rows) return 'This goes to the family’s contact on file right away.';
    if (!rows.length) return channel === 'sms' ? 'No mobile number on file for this family.' : 'No email on file for this family.';
    return 'Goes right away to ' + rows.map(function (row) { return esc(row.name) + ', ' + esc(window.CrmMessageSend.show(row.address)); }).join('; ') + '.';
  }

  function sendLiveReply() {
    if (!ui.thread || ui.replyBusy) return;
    var channel = ui.replyChannel === 'email' ? 'email' : 'sms';
    var draft = document.getElementById('staff-draft');
    if (draft) ui.draft = draft.value;
    var text = (ui.draft || '').trim();
    if (!text) { toast('bad', 'Write a reply first.'); return; }
    if (pictureWait()) return;
    if (!canSendLive(channel)) { toast('bad', 'That channel is not available on the live CRM yet. Nothing was sent.'); return; }
    var id = ui.thread.id;
    var key = JSON.stringify([id, channel, text]);
    if (ui.thread.sendKey !== key) { ui.thread.sendKey = key; ui.thread.sendId = window.CrmMessageSend.newId(); }
    ui.replyBusy = true;
    render();
    uiLib.api('/v1/messages/threads/' + encodeURIComponent(id) + '/reply', {
      method: 'POST', body: { channel: channel, body: text, sendId: ui.thread.sendId },
    }).then(function (res) {
      ui.replyBusy = false;
      if (!res.ok) {
        toast('bad', window.CrmMessageSend.errorText(res) + (res.offline ? ' Press send again. The family will not get it twice.' : ''));
        return;
      }
      if (ui.thread && ui.thread.id === id) openThread(id);
      toast('ok', res.body && res.body.status === 'already_sent' ? 'That reply already went out.' : (channel === 'sms' ? 'Reply texted' : 'Reply emailed') + (res.body && res.body.to && res.body.to.length ? ' to ' + res.body.to.map(window.CrmMessageSend.show).join(', ') : '') + '.');
    });
  }

  /* ---------------------------------------------------------------------- *
   * Messaging history (read-only). Unified log of messages OUT and IN
   * across email + SMS. Live: GET /v1/messages/history (outbound
   * transactional + automation steps, inbound SMS replies), scoped to the
   * signed-in staff's schools. Demo: a small deterministic sample. Reading
   * only — no send actions here, nothing leaves the device.
   * ---------------------------------------------------------------------- */

  function sampleHistory() {
    var day = String(store.today || '2026-12-04');
    return [
      { id: 's1', direction: 'received', channel: 'sms', party: 'Texter (sample)', subjectOrPreview: 'Thanks! See you Monday 🙌', body: 'Thanks! See you Monday 🙌', status: 'received', at: day + 'T15:12:00-06:00' },
      { id: 's2', direction: 'sent', channel: 'email', party: 'Riley Chen', subjectOrPreview: 'Your payment receipt', body: 'Receipt for November tuition. Thank you!', status: 'sent', at: day + 'T09:04:00-06:00' },
      { id: 's3', direction: 'sent', channel: 'sms', party: 'Jordan Lee', subjectOrPreview: 'Class reminder: 5:00pm today', body: 'Class reminder: 5:00pm today', status: 'delivered', at: day + 'T08:30:00-06:00' },
      { id: 's4', direction: 'received', channel: 'sms', party: 'Texter (sample)', subjectOrPreview: 'STOP', body: 'STOP', status: 'received', at: day + 'T07:58:00-06:00' },
      { id: 's5', direction: 'sent', channel: 'email', party: null, subjectOrPreview: 'Payment failed notice', body: null, status: 'failed', at: day + 'T06:45:00-06:00' },
      { id: 's6', direction: 'sent', channel: 'email', party: 'Sam Rivera', subjectOrPreview: 'Welcome to the dojang!', body: 'Hi Sam, welcome! Here is what to expect in week one.', status: 'sent', at: day + 'T06:10:00-06:00' }
    ];
  }

  function histWhen(iso) {
    var dt = new Date(iso);
    if (isNaN(dt.getTime())) return String(iso || '');
    try {
      return new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(dt);
    } catch (err) { return String(iso || ''); }
  }

  function histStatusBadge(status) {
    var s = String(status || '');
    var cls = (s === 'failed') ? ' bad' : (s === 'sent' || s === 'delivered') ? ' ok' : '';
    var label = s ? (s.charAt(0).toUpperCase() + s.slice(1)) : '—';
    return '<span class="badge' + cls + '">' + esc(label) + '</span>';
  }

  function histCard(it) {
    var dirBadge = it.direction === 'received'
      ? '<span class="badge">Received</span>'
      : '<span class="badge ok">Sent</span>';
    var chanBadge = '<span class="badge">' + (it.channel === 'sms' ? 'SMS' : 'Email') + '</span>';
    var party = it.party ? esc(it.party) : (it.direction === 'received' ? 'Unknown sender' : 'Recipient not stored');
    var lead = it.direction === 'received' ? 'From ' : 'To ';
    return '<div class="card hist-card">' +
      '<div class="meta hist-tags">' + dirBadge + ' ' + chanBadge + ' · ' + esc(histWhen(it.at)) + '</div>' +
      '<strong>' + esc(it.subjectOrPreview || '(no subject)') + '</strong>' +
      (it.body ? '<p>' + esc(it.body) + '</p>' : '') +
      '<div class="meta">' + lead + party + (it.to && window.CrmMemberInfo ? ' at <strong>' + esc(window.CrmMemberInfo.address(it.to)) + '</strong>' : '') + ' · ' + histStatusBadge(it.status) + '</div>' +
      '</div>';
  }

  /** The preview studio's log. The live desk uses CrmMessageCenter and never shows this. */
  function historyView() {
    var chCur = ui.histChannel || 'all';
    var filtered = sampleHistory().filter(function (it) { return chCur === 'all' || it.channel === chCur; });
    function chipRow(act, cur, opts) {
      return '<div class="chips">' + opts.map(function (o) {
        return '<button type="button" class="chip' + (cur === o[0] ? ' on' : '') + '" data-act="' + act + '" data-val="' + o[0] + '" aria-pressed="' + (cur === o[0] ? 'true' : 'false') + '">' + esc(o[1]) + '</button>';
      }).join('') + '</div>';
    }
    return chipRow('hist-channel', chCur, [['all', 'Texts and emails'], ['email', 'Emails'], ['sms', 'Texts']]) +
      '<p class="lede">Sample messages for the preview studio. Nothing is sent.</p>' +
      (filtered.length ? filtered.map(histCard).join('') : '<div class="card"><p class="meta">No messages match these filters.</p></div>');
  }

  /** The message center, or null in the preview studio. */
  function center() {
    return uiLib.dataMode() === 'live' && liveSignedIn() ? window.CrmMessageCenter || null : null;
  }
  function centerCtx() {
    return {
      ui: ui, esc: esc, api: uiLib.api, render: render, toast: toast, when: histWhen,
      schools: schoolOptions(), scope: currentScope(), side: sideNow() === 'both' ? '' : sideNow(), canSend: canSendLive,
      school: function (id) { return uiLib.school(id).name; },
      tools: function (id) { return composeToolsHtml(id, true); },
    };
  }
  function pullInbox() {
    if (sideNow() !== 'both' && window.CrmSide.waiting()) return;
    if (center() && ui.tab === 'inbox') center().pull(centerCtx());
    if (ui.inboxView === 'family') pullThreads();
    if (window.CrmNewsletterStudio && liveDesk() && liveSignedIn()) {
      window.CrmNewsletterStudio.pull({ live: true, api: uiLib.api, render: render, toast: toast, schools: previewSchools() });
    }
  }

  function emailOn(school, code) {
    var bag = store.emailToggles[school] || {};
    return bag[code] !== false;
  }

  function connectSheet() {
    if (!ui.connect) return '';
    return '<div class="sheet"><div class="panel"><h2>Sandbox connection</h2><p class="lede">Use Demo or Live in the top bar. Live talks to the sandbox API. Charges stay off.</p>' +
      uiLib.signCard('staff') +
      '<div class="stack"><button type="button" class="big" data-act="connect-off">Use Demo</button>' +
      '<button type="button" class="big" data-act="reset">Reset sample data</button></div></div></div>';
  }

  /* ---------------------------------------------------------------------- *
   * HQ Home · Members pipeline · Social · Email audience · Quick punch
   * All preview/sample. Live calls fall back to the sample studio and never
   * charge, send, or post. Backends: GET /v1/hq/summary,
   * GET /v1/members/pipeline, GET/POST /v1/social/submissions,
   * POST /v1/audience/resolve, GET /v1/shop/inventory + /v1/pro-shop/board.
   * ---------------------------------------------------------------------- */

  var REV_CATS = {
    lvlup: [
      ['tuition', 'Tuition'],
      ['events', 'Events'],
      ['merchandise', 'Merchandise'],
      ['private_lessons', 'Private lessons'],
    ],
    goninja: [
      ['afterschool', 'After School'],
      ['summer_camp', 'Summer Camp'],
      ['misc_events', 'Events'],
      ['mvmt_academy', 'MVMT Academy'],
      ['merch', 'Merchandise'],
      ['birthday_parties', 'Birthday Parties'],
    ],
  };

  function brandOfSchool(id) {
    if (String(id || '').indexOf('goninja') === 0) return 'goninja';
    var place = uiLib.school(id);
    return place && place.brand === 'goninja' ? 'goninja' : 'lvlup';
  }

  function visibleBrands() {
    var scope = store.schoolScope || 'all';
    if (scope === 'all') {
      var allowed = ui.allowedSchools;
      if (allowed && allowed.length) {
        var set = {};
        allowed.forEach(function (id) { set[brandOfSchool(id)] = true; });
        return Object.keys(set);
      }
      return ['lvlup', 'goninja'];
    }
    return [brandOfSchool(scope)];
  }

  // Deterministic sample revenue so the tiles are stable between renders.
  function sampleSeed(text) {
    var seed = 0;
    var str = String(text || '');
    for (var i = 0; i < str.length; i++) seed = (seed * 31 + str.charCodeAt(i)) % 100000;
    return seed;
  }

  function sampleSeries(brand, cat, base) {
    var out = [];
    var seed = sampleSeed(brand + ':' + cat);
    for (var i = 0; i < 6; i++) {
      var wobble = ((seed + i * 97) % 23) - 9; // -9..13 percent
      out.push(Math.max(0, Math.round(base * (1 + wobble / 100))));
    }
    out[5] = base; // last point is the current month
    return out;
  }

  function hqRevenueFor(brand) {
    var bases = brand === 'goninja'
      ? { afterschool: 2140000, summer_camp: 0, misc_events: 318000, mvmt_academy: 486000, merch: 94000, birthday_parties: 268000 }
      : { tuition: 8640000, events: 412000, merchandise: 173000, private_lessons: 0 };
    var byCategory = {};
    var totalCents = 0;
    REV_CATS[brand].forEach(function (row) {
      var cat = row[0];
      // private_lessons / afterschool / summer_camp are "no derivable source" → null.
      var isNull = (brand === 'lvlup' && cat === 'private_lessons') ||
        (brand === 'goninja' && (cat === 'afterschool' || cat === 'summer_camp'));
      var cents = isNull ? null : (bases[cat] || 0);
      byCategory[cat] = cents;
      if (cents) totalCents += cents;
    });
    return { byCategory: byCategory, totalCents: totalCents };
  }

  function hqSlotsToday() {
    return classesHere(store.today).map(function (cls) {
      return {
        id: cls.id,
        locationId: cls.locationId,
        brand: brandOfSchool(cls.locationId),
        title: cls.title,
        instructor: cls.instructor || null,
        startsAt: cls.time || null,
        capacity: cls.capacity || null,
        status: 'scheduled',
      };
    });
  }

  function hqEvents() {
    return catalogEvents().filter(function (row) {
      return eventInView(row) && (!row.date || row.date >= store.today);
    }).sort(function (a, b) {
      return String(a.date + a.time).localeCompare(String(b.date + b.time));
    }).map(function (row) {
      var cap = Number(row.capacity) || 0;
      var reg = Number(row.registered) || 0;
      return {
        id: row.id,
        locationId: row.locationId,
        brand: brandOfSchool(row.locationId),
        name: row.title,
        eventType: row.type || 'Event',
        startsOn: row.date || null,
        capacity: cap || null,
        registered: reg,
        fill: cap ? Math.min(1, reg / cap) : null,
      };
    });
  }

  function hqSample() {
    var brands = visibleBrands();
    var revenue = {};
    brands.forEach(function (brand) { revenue[brand] = hqRevenueFor(brand); });
    return {
      asOf: store.today,
      scope: (store.schoolScope || 'all') === 'all' ? null : [store.schoolScope],
      brands: brands,
      revenueMonth: { from: String(store.today).slice(0, 8) + '01', through: store.today },
      revenue: revenue,
      classesToday: hqSlotsToday(),
      upcomingEvents: hqEvents(),
      birthdaysInClass: hqBirthdaysSample(),
      readOnly: true,
      live: false,
      sample: true,
    };
  }

  // Birthdays-in-class heads-up (GET /v1/hq/summary -> birthdaysInClass): students
  // whose birthday lands on a day their school holds a class they attend. This is
  // the offline/demo fallback; the live list comes from hqData().birthdaysInClass.
  // Self-contained home-render block (hqBirthdaysSample + birthdaysInClassHtml).
  function hqBirthdaysSample() {
    var scope = store.schoolScope || 'all';
    var base = scope === 'all' ? 'waunakee' : scope;
    if (!inView(base)) return [];
    var ninja = brandOfSchool(base) === 'goninja';
    var dow = new Date(store.today + 'T12:00:00Z').getUTCDay();
    return [{
      memberId: 'bday-sample-1',
      name: 'Avery Sample',
      locationId: base,
      brand: brandOfSchool(base),
      date: store.today,
      weekday: dow,
      turnsAge: 9,
      classes: [{ title: ninja ? 'Ninja class' : 'Tigers', program: ninja ? 'goninja' : 'tigers', startLocal: '16:00' }],
      inClass: true,
    }];
  }

  function birthdaysInClassHtml(summary) {
    var rows = (summary && summary.birthdaysInClass) || [];
    if (!rows.length) return '';
    var items = rows.map(function (b) {
      var isToday = b.date === store.today;
      var when = isToday ? 'Today' : rules.prettyDate(b.date);
      var age = (b.turnsAge != null && b.turnsAge > 0) ? ('turns ' + b.turnsAge) : '';
      var meta = [when, age, uiLib.school(b.locationId).name].filter(Boolean).join(' · ');
      return '<div class="card bday-row"><div class="split"><strong>🎂 ' + esc(b.name) + '</strong>' +
        (isToday && b.inClass === true ? '<span class="badge ok">In class today</span>' : '') + '</div>' +
        '<span class="meta">' + esc(meta) + '</span></div>';
    }).join('');
    return '<div class="bday-wrap"><h3 class="hq-sub">Birthdays</h3><div class="bday-list">' + items + '</div></div>';
  }

  function hqData() {
    if (ui.hqLive && uiLib.dataMode() === 'live') return ui.hqLive;
    if (liveDesk()) {
      return {
        asOf: store.today,
        scope: (store.schoolScope || 'all') === 'all' ? null : [store.schoolScope],
        brands: [],
        revenueMonth: { from: String(store.today).slice(0, 8) + '01', through: store.today },
        revenue: {},
        classesToday: [],
        upcomingEvents: [],
        birthdaysInClass: [],
        readOnly: true,
        live: true,
        sample: false,
      };
    }
    return hqSample();
  }

  function pullCrmVitals() {
    if (uiLib.dataMode() !== 'live' || !liveSignedIn()) { ui.crmVitals = null; ui.crmToday = liveDesk() ? ui.crmToday : null; return; }
    uiLib.api('/v1/desk/vitals').then(function (res) {
      if (res.ok && res.body && res.body.enabled) { ui.crmVitals = res.body; render(); }
      else ui.crmVitals = null;
    });
  }

  function liveScopeQuery() {
    var scope = store.schoolScope || 'all';
    var q = 'asOf=' + encodeURIComponent(store.today);
    if (scope && scope !== 'all') q += '&locationId=' + encodeURIComponent(scope);
    return [q].concat(sideQuery()).join('&');
  }

  function pullLiveToday() {
    if (!liveDesk() || !liveSignedIn()) { ui.crmToday = null; ui.crmTodayError = ''; return; }
    // Counted, not compared by school: a one-school login goes from "all" to its school without asking again.
    var seq = ui.todaySeq = (ui.todaySeq || 0) + 1;
    var asked = Date.now();
    var askedFor = store.schoolScope || 'all';
    uiLib.api('/v1/desk/today?' + liveScopeQuery()).then(function (res) {
      // Asked again since, for another school or a reload. That answer is on the way.
      if (seq !== ui.todaySeq) return;
      if (res.ok && res.body && (res.body.source === 'crm' || res.body.live === true)) {
        ui.crmToday = res.body;
        ui.crmTodayError = '';
        if (window.CrmCheckIn) window.CrmCheckIn.seed(res.body, store.today, asked, askedFor);
        ui.crmVitals = {
          enabled: true,
          revenueCents: res.body.revenueCents,
          collected: res.body.collected,
          headcount: res.body.headcount,
        };
        render();
      } else {
        // Keep the last successful payload. Never invent $0 / 0 tiles.
        ui.crmTodayError = res.offline
          ? 'Vital Stats could not be loaded. The CRM did not answer.'
          : 'Vital Stats could not be loaded.';
        render();
      }
    });
  }

  function pullLiveEvents() {
    if (!liveSignedIn()) return;
    if (sideNow() !== 'both' && window.CrmSide.waiting()) return;
    var ofSide = sideNow();
    uiLib.api(liveDesk() ? '/v1/desk/events' + sideQuery().map(function (one) { return '?' + one; }).join('') : '/v1/events?filter=all').then(function (res) {
      if (ofSide !== sideNow()) return; // the side changed while this was on its way
      if (res.ok && res.body && res.body.events && res.body.charges === false) {
        ui.liveEvents = res.body.events;
        ui.payOnlineSchools = res.body.payOnlineSchools || [];
        ui.liveEventsError = '';
        if (ui.eventWaiting) {
          openEvent(ui.eventWaiting);
          if (ui.eventWaiting) { closeEvent(); toast('bad', 'That event did not open. It may be removed, or at a school that is not chosen here.'); return; }
        }
        render();
      } else if (liveDesk()) {
        ui.liveEventsError = res.offline
          ? 'Upcoming events could not be loaded. The CRM did not answer.'
          : 'Upcoming events could not be loaded.';
        render();
      }
    });
  }

  /** A link to a class that is not in the list that just came. */
  function deadClassLink() {
    if (!ui.classLink || ui.classLink !== ui.classOpen) return;
    ui.classLink = '';
    if (classById(ui.classOpen)) return;
    ui.classOpen = '';
    toast('bad', 'That class did not open. It may be over, removed, or at a school that is not chosen here.');
  }

  function pullLiveSessions(again) {
    if (!liveDesk() || !liveSignedIn()) { ui.liveSessions = []; return; }
    // Today needs one week. The calendar asks for the wider range when it opens.
    var wide = ui.tab === 'schedule' || !!ui.sessionsLiveLoaded;
    ui.sessionsWide = wide;
    var from = rules.addDays(store.today, wide ? -45 : 0);
    var through = rules.addDays(store.today, wide ? 75 : 7);
    ui.sessionsSeq = (ui.sessionsSeq || 0) + 1;
    var seq = ui.sessionsSeq;
    uiLib.api('/v1/schedule/sessions?from=' + encodeURIComponent(from) + '&through=' + encodeURIComponent(through) + '&to=' + encodeURIComponent(through) + ((store.schoolScope && store.schoolScope !== 'all') ? '&locationId=' + encodeURIComponent(store.schoolScope) : '') + sideQuery().map(function (one) { return '&' + one; }).join('')).then(function (res) {
      if (seq !== ui.sessionsSeq) return;
      if (res.ok && res.body && Array.isArray(res.body.sessions)) { ui.liveSessions = res.body.sessions; ui.liveSessionsError = ''; deadClassLink(); }
      else if (again === true && ui.liveSessions) return; // the list on screen stays
      else ui.liveSessionsError = 'Classes did not load.' + (res.offline ? ' The CRM did not answer.' : '');
      ui.holdScroll = true;
      render();
    });
  }

  function pullLiveLeads() {
    if (!liveDesk() || !liveSignedIn()) { ui.liveLeads = []; return; }
    var scope = store.schoolScope || 'all';
    var params = sideQuery();
    if (scope !== 'all') params.push('locationId=' + encodeURIComponent(scope));
    if (ui.query) params.push('q=' + encodeURIComponent(ui.query));
    params.push('limit=50');
    params.push('offset=' + encodeURIComponent(String(ui.leadOffset || 0)));
    var asked = askedFor();
    uiLib.api('/v1/desk/leads?' + params.join('&')).then(function (res) {
      if (asked !== askedFor()) return;
      var got = res.ok && res.body && Array.isArray(res.body.leads);
      ui.liveLeadsError = got ? '' : 'Leads did not load.' + (res.offline ? ' The CRM did not answer.' : '');
      ui.liveLeads = got ? res.body.leads : [];
      ui.liveLeadsTotal = (got && res.body.total != null) ? Number(res.body.total) || 0 : ui.liveLeads.length;
      render();
    });
  }

  function pullLiveDesk() {
    if (!liveDesk() || !liveSignedIn()) return;
    uiLib.api('/v1/staff/me').then(function (res) {
      ui.deskAnswered = true;
      if (!res.ok || !res.body) {
        if (window.CrmSide) window.CrmSide.lost();
        ui.billingError = ui.billingError || 'These totals did not load.';
        render();
        return;
      }
      setActor(res.body.email || ui.actorEmail);
      ui.actorName = res.body.name || '';
      ui.actorFirstName = res.body.firstName || '';
      ui.allowedSchools = res.body.allSchools ? null : (res.body.locationIds || []);
      ui.schoolsKnown = true;
      ui.settingsRight = res.body.access ? res.body.access.settings === true : res.body.allSchools === true || res.body.role === 'admin';
      ui.canFinance = res.body.canFinance === true;
      ui.access = res.body.access || null;
      ui.moneySchools = res.body.moneySchools || null;
      // An older CRM does not say, so an owner is the login that sees every school.
      ui.mayCash = res.body.canTakeCash == null ? res.body.allSchools === true : res.body.canTakeCash === true;
      ui.mayCancelClass = res.body.canCancelClass !== false;
      ui.freeClassSchools = res.body.freeClassSchools || null;
      // Instructors do not enroll anyone, so they do not get the Memberships page.
      ui.mayEnroll = res.body.canEnroll !== false;
      if (window.CrmReferrals && ui.mayEnroll) window.CrmReferrals.learn();
      if (window.CrmSide && window.CrmSide.learn(res.body.sides)) sideMoved(true); // asks for the lists, billing too
      else pullBillingSummary();
      settleScope();
      render();
    });
    if (sideNow() === 'both' || !window.CrmSide.waiting()) pullForSchool();
  }

  /** Everything on screen that changes with the school picker. */
  /**
   * What a school's pages need. `picked`: somebody chose another school at the top. Three lists are asked for every
   * school of the login at once and sorted on the page, so a pick does not ask for them again: it is the same question.
   * They are still asked at sign-in, when the side changes, when their own page opens, and when one did not load.
   */
  function pullForSchool(picked) {
    if (!liveDesk() || !liveSignedIn()) return;
    var again = picked !== true || ui.everySchoolAsked !== sideNow();
    ui.everySchoolAsked = sideNow();
    pullLiveToday();
    pullLiveSessions();
    pullLiveLeads();
    if (sideNow() !== 'goninja') pullHq();
    if (ui.schoolsKnown) pullBillingSummary();
    if (window.CrmFirstClass && sideNow() !== 'goninja') window.CrmFirstClass.load(firstCtx()); // free first classes are LVLUP's
    if (window.CrmMemberAutomations && sideNow() !== 'goninja') window.CrmMemberAutomations.loadTasks(firstCtx());
    ui.pipelineCountAsked = false;
    if (ui.peopleView === 'ads') pullAds();
    var radar = window.CrmRetentionRadar;
    var asks = window.CrmFamilyRequests;
    if (radar && sideNow() !== 'goninja' && (again || ui.tab === 'radar' || !radar.loaded(radarCtx().side))) radar.pull(radarCtx());
    if (asks && sideNow() !== 'goninja' && (again || ui.tab === 'family-requests' || !asks.state.data || asks.state.error)) asks.pull(familyCtx());
    if (window.CrmFamilyGroups && sideNow() !== 'goninja' && (again || ui.tab === 'family-groups')) window.CrmFamilyGroups.pull(familyGroupsCtx(), ui.tab === 'family-groups');
    if (ui.tab === 'referrals' && window.CrmReferrals) window.CrmReferrals.pull(true);
    // The count on the menu row. Nothing is asked for while the switch is off, or on the Go Ninja side.
    if (sideNow() !== 'goninja' && lifeLinksOn()) window.CrmLifeLinks.pull(priceCtx(), again || ui.tab === 'lifelinks');
  }

  function pullHq() {
    if (uiLib.dataMode() !== 'live' || !uiLib.token()) { ui.hqLive = null; return; }
    var scope = store.schoolScope || 'all';
    var q = scope === 'all' ? '' : '&locationId=' + encodeURIComponent(scope);
    var asked = askedFor();
    uiLib.api('/v1/hq/summary?asOf=' + encodeURIComponent(store.today) + q).then(function (res) {
      if (asked !== askedFor()) return;
      if (res.ok && res.body && res.body.revenue) { ui.hqLive = res.body; render(); }
      else ui.hqLive = null;
    });
  }

  function brandLabel(brand) { return brand === 'goninja' ? 'Go Ninja' : 'LVLUP'; }

  function hqRevenueTotal(summary) {
    var total = 0;
    (summary.brands || []).forEach(function (brand) {
      var rev = summary.revenue && summary.revenue[brand];
      if (rev && typeof rev.totalCents === 'number') total += rev.totalCents;
    });
    return total;
  }

  // Attrition and new members come from the growth book:
  // cancellations ÷ starting active members, and new enrollments.
  // The book runs through November 2026. December has no rows.
  function hqMovement() {
    var api = growthApi();
    if (!api || !api.attritionReport) return null;
    var cells = growthCells() || [];
    var scope = store.schoolScope || 'all';
    var allowed = ui.allowedSchools;
    if (scope === 'all' && allowed && allowed.length) {
      cells = cells.filter(function (cell) { return allowed.indexOf(cell.locationId) >= 0; });
    }
    var months = api.GROWTH_MONTHS || [];
    var month = months.indexOf(ui.growthMonth) >= 0 ? ui.growthMonth : months[months.length - 1];
    if (!month) return null;
    try { return api.attritionReport(scope, month, cells); }
    catch (err) { return null; }
  }

  function hqMovementIsSample() {
    return !(uiLib.dataMode() === 'live' && ui.growthCells && ui.growthCells.length);
  }

  function hqMonthShort(isoMonth) {
    var names = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    var n = Number(String(isoMonth || '').slice(5, 7));
    return names[n - 1] || String(isoMonth || '');
  }

  function hqRecentMonthLabels() {
    var parts = String(store.today || '2026-12-01').split('-').map(Number);
    var names = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    var out = [];
    var i;
    for (i = 5; i >= 0; i--) {
      var dt = new Date(Date.UTC(parts[0], (parts[1] || 1) - 1 - i, 1));
      out.push(names[dt.getUTCMonth()]);
    }
    return out;
  }

  function hqSchoolName(id, fallback) {
    var place = uiLib.school(id);
    if (place && place.name && place.name !== id) return place.name;
    return fallback || id;
  }

  function hqKpiModel(summary, movement) {
    var sampleMove = hqMovementIsSample();
    var moveNote = 'No source yet';
    if (movement && movement.summary) {
      moveNote = hqMonthShort(movement.month) + (sampleMove ? ' · sample' : '');
    }
    var revenue = hqRevenueTotal(summary);
    var attrition = movement && movement.summary ? movement.summary.attritionPct : null;
    var members = movement && movement.summary ? movement.summary.newEnrollments : null;
    return {
      revenue: {
        label: 'Revenue',
        value: uiLib.money(revenue),
        empty: false,
        note: summary.sample
          ? ((store.schoolScope || 'all') === 'all' ? 'This month · sample' : brandLabel(brandOfSchool(store.schoolScope)) + ' · sample')
          : 'This month',
        series: summary.sample ? sampleSeries('scope', 'revenue', revenue) : null,
        seriesLabels: hqRecentMonthLabels(),
        kind: 'money',
      },
      attrition: {
        label: 'Attrition',
        value: attrition == null ? '—' : attrition.toFixed(1) + '%',
        empty: attrition == null,
        note: attrition == null ? 'No source yet' : moveNote,
        series: movement ? movement.trend.map(function (row) { return row.attritionPct; }) : null,
        seriesLabels: movement ? movement.trend.map(function (row) { return row.short || hqMonthShort(row.month); }) : [],
        kind: 'pct',
      },
      members: {
        label: 'New members',
        value: members == null ? '—' : String(members),
        empty: members == null,
        note: members == null ? 'No source yet' : moveNote,
        series: movement ? movement.trend.map(function (row) { return row.newEnrollments; }) : null,
        seriesLabels: movement ? movement.trend.map(function (row) { return row.short || hqMonthShort(row.month); }) : [],
        kind: 'count',
      },
      arm: {
        label: 'ARM',
        value: '—',
        empty: true,
        note: 'No source yet',
        series: null,
        seriesLabels: [],
        kind: 'money',
      },
    };
  }

  function hqFormatPoint(kind, n) {
    if (typeof n !== 'number') return '—';
    if (kind === 'money') return uiLib.money(n);
    if (kind === 'pct') return n.toFixed(1) + '%';
    return String(Math.round(n));
  }

  function hqBars(labels, series, kind) {
    var nums = (series || []).filter(function (n) { return typeof n === 'number'; });
    if (nums.length < 2) return '';
    var max = Math.max.apply(null, nums) || 1;
    return (series || []).map(function (n, i) {
      var w = typeof n === 'number' ? Math.round((n / max) * 100) : 0;
      return '<div class="hq-barrow"><span>' + esc(labels[i] || '') + '</span>' +
        '<div class="bar"><span style="width:' + w + '%"></span></div><strong>' + esc(hqFormatPoint(kind, n)) + '</strong></div>';
    }).join('');
  }

  function sparklineSvg(values) {
    var nums = (values || []).filter(function (n) { return typeof n === 'number'; });
    if (nums.length < 2) return '';
    var max = Math.max.apply(null, nums);
    var min = Math.min.apply(null, nums);
    var span = max - min || 1;
    var w = 100;
    var h = 28;
    var step = w / (nums.length - 1);
    var pts = nums.map(function (n, i) {
      var x = Math.round(i * step);
      var y = Math.round(h - 2 - ((n - min) / span) * (h - 4));
      return x + ',' + y;
    }).join(' ');
    return '<svg class="spark-line" viewBox="0 0 ' + w + ' ' + h + '" preserveAspectRatio="none" aria-hidden="true">' +
      '<polyline points="' + pts + '" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  }

  function hqKpiTile(id, model) {
    var row = model[id];
    var open = ui.hqDetail === id;
    var nums = (row.series || []).filter(function (n) { return typeof n === 'number'; });
    var spark = nums.length > 1 ? '<span class="spark">' + sparklineSvg(nums) + '</span>' : '';
    var shown = row.empty ? '<span class="hq-null">' + row.value + '</span>' : esc(row.value);
    return '<button type="button" class="kpi hq-tile' + (open ? ' on' : '') + (row.empty ? ' muted' : '') + '"' +
      ' data-act="hq-detail" data-key="' + esc(id) + '"' +
      ' aria-pressed="' + (open ? 'true' : 'false') + '">' +
      '<span>' + esc(row.label) + '</span><strong>' + shown + '</strong>' + spark +
      '<span class="meta">' + esc(row.note) + '</span></button>';
  }

  function hqDetailPanel(summary) {
    if (!ui.hqDetail) return '';
    var movement = hqMovement();
    var model = hqKpiModel(summary, movement);
    var row = model[ui.hqDetail];
    if (!row) return '';
    var close = '<button type="button" class="textbtn" data-act="hq-detail-close">Close</button>';
    if (ui.hqDetail === 'arm') {
      return '<section class="card hq-panel"><div class="split"><h3>ARM</h3>' + close + '</div>' +
        '<p class="quiet">No source yet. Average revenue per member is all revenue — memberships + sales/POS + pending — divided by paying members. This sandbox summary does not have those GymDesk parts, so there is no figure to show.</p></section>';
    }
    var explain = '';
    var bySchool = '';
    if (ui.hqDetail === 'revenue') {
      explain = summary.sample
        ? 'Sample total for this month. It adds the category totals on this summary. Private lessons, After School, and Summer Camp have no source and are left out.'
        : 'This month, from open and paid invoices in the current scope.';
      var scope = store.schoolScope || 'all';
      if (summary.sample && scope !== 'all') {
        explain += ' The sandbox ledger is per brand, so ' + hqSchoolName(scope) + ' shows the ' + brandLabel(brandOfSchool(scope)) + ' total.';
      }
      bySchool = (summary.brands || []).map(function (brand) {
        var rev = summary.revenue[brand];
        if (!rev) return '';
        return '<div class="card hq-school"><strong>' + esc(brandLabel(brand)) + '</strong><span class="meta">' + esc(uiLib.money(rev.totalCents)) + ' this month</span></div>';
      }).join('');
    } else if (ui.hqDetail === 'attrition') {
      explain = 'Cancellations divided by members active at the start of the month. The goal is 3% or under.' +
        (hqMovementIsSample() ? ' Sample counts from the growth book, through ' + (movement ? movement.monthLabel : 'November') + '.' : '');
      bySchool = movement ? movement.bySchool.map(function (school) {
        var bit = school.attritionPct == null ? '—' : school.attritionPct.toFixed(1) + '%';
        return '<div class="card hq-school"><strong>' + esc(hqSchoolName(school.id, school.name)) + '</strong><span class="meta">' + esc(bit) + '</span></div>';
      }).join('') : '';
    } else if (ui.hqDetail === 'members') {
      explain = 'New enrollments.' + (hqMovementIsSample() ? ' Sample counts from the growth book, through ' + (movement ? movement.monthLabel : 'November') + '.' : '');
      bySchool = movement ? movement.bySchool.map(function (school) {
        return '<div class="card hq-school"><strong>' + esc(hqSchoolName(school.id, school.name)) + '</strong><span class="meta">' + esc(String(school.newEnrollments)) + '</span></div>';
      }).join('') : '';
    }
    var bars = hqBars(row.seriesLabels, row.series, row.kind);
    var trendNote = '';
    if (ui.hqDetail === 'revenue' && summary.sample && bars) {
      trendNote = 'Sample trend. The latest month is this month’s total. Earlier months are a stable sample shape, not a ledger.';
    } else if (bars) {
      trendNote = (hqMovementIsSample() ? 'Sample. ' : '') + 'Six-month trend.';
    } else if (ui.hqDetail === 'revenue') {
      trendNote = 'No monthly history on this summary yet.';
    }
    return '<section class="card hq-panel"><div class="split"><h3>' + esc(row.label) + '</h3>' + close + '</div>' +
      '<p>' + explain + '</p>' +
      (trendNote ? '<p class="meta">' + esc(trendNote) + '</p>' : '') +
      (bars ? '<div class="hq-bars">' + bars + '</div>' : '') +
      (bySchool ? '<h4 class="hq-sub">' + (ui.hqDetail === 'revenue' ? 'By brand' : 'By school') + '</h4><div class="stack">' + bySchool + '</div>' : '') +
      '</section>';
  }

  function firstNameFromEmail(email) {
    var local = String(email || '').split('@')[0].split(/[.+_-]/)[0];
    if (!local || /\d/.test(local)) return '';
    return local.charAt(0).toUpperCase() + local.slice(1).toLowerCase();
  }

  // Greeting name: the signed-in actor's first name. Live reads /v1/me's email
  // (shown only to that signed-in user, on their own dashboard); demo falls back
  // to the sample desk staff. Never a hard-coded real person.
  function hqGreetName() {
    if (liveDesk() || uiLib.dataMode() === 'live') {
      if (ui.actorFirstName) return ui.actorFirstName;
      if (ui.actorName) return String(ui.actorName).split(' ')[0];
      if (ui.actorEmail) return firstNameFromEmail(ui.actorEmail);
      return '';
    }
    var staff = currentStaff();
    if (staff && staff.name) return String(staff.name).split(' ')[0];
    return '';
  }

  // Admin / owner view mirrors the existing role-based default-location logic:
  // allowedSchools == null means admin (sees every school; the demo default).
  function hqIsAdmin() { return ui.allowedSchools == null; }

  function hqSchoolCount() {
    if (sideNow() !== 'both') return window.CrmSide.here().length || 1;
    // One school is chosen at the top, so the line counts that one, as a side already does.
    if (liveDesk() && (store.schoolScope || 'all') !== 'all') return 1;
    if (hqIsAdmin()) {
      var all = window.LvlupSchoolHome ? window.LvlupSchoolHome.SCHOOLS : [];
      return all.length || 6;
    }
    return (ui.allowedSchools || []).length || 1;
  }

  function hqHomeName() {
    var scope = store.schoolScope || 'all';
    var homeId = scope !== 'all' ? scope : (ui.allowedSchools && ui.allowedSchools[0]);
    return homeId ? uiLib.school(homeId).name : 'your school';
  }

  function hqDayLine(n, m) {
    var parts = String(store.today).split('-').map(Number);
    var dt = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
    var day;
    try {
      day = new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' }).format(dt);
    } catch (err) { day = rules.prettyDate(store.today); }
    return day + ' · ' + n + ' school' + (n === 1 ? '' : 's') + (m == null ? '' : ' · ' + m + ' class' + (m === 1 ? '' : 'es') + ' today');
  }

  function hqHeaderHtml(summary) {
    var first = hqGreetName();
    var admin = hqIsAdmin();
    var n = hqSchoolCount();
    var m = (summary.classesToday || []).length;
    var liveTag = (!liveDesk() && summary.live === false && !summary.sample) ? ' <span class="badge portal">Live sandbox</span>' : '';
    var scopeNote = admin
      ? 'Owner view — all ' + n + ' schools rolled up by default.'
      : 'Defaulting to your home school (' + esc(hqHomeName()) + ') — switch the picker to see others.';
    return '<div class="hq-header">' +
      '<h2 class="hq-greeting">Good morning' + (first ? ', ' + esc(first) : '') + liveTag + '</h2>' +
      '<p class="hq-dayline">' + esc(hqDayLine(n, m)) + '</p>' +
      '<p class="hq-scope">' + scopeNote + '</p>' +
      '<p class="meta hq-reassure">Revenue, attrition, new members, and ARM. Who is teaching today, and event fill. Read-only. Nothing is charged.</p>' +
      '</div>';
  }

  // Schools that get a Teaching today column. The owner "all schools" view
  // keeps every in-scope school, including one with an empty day. A picker
  // set to one school does not invent empty columns for the others.
  function teachColumnSchools() {
    var list = (window.LvlupSchoolHome && window.LvlupSchoolHome.SCHOOLS) || [];
    var scope = store.schoolScope || 'all';
    var allowed = ui.allowedSchools;
    return list.filter(function (school) {
      if (allowed && allowed.length && allowed.indexOf(school.id) < 0) return false;
      if (scope !== 'all' && school.id !== scope) return false;
      return true;
    });
  }

  function teachBrand(school) {
    var brand = String(school.brand || '').toLowerCase();
    if (brand === 'goninja' || brand === 'go ninja') return 'goninja';
    if (String(school.id || '').indexOf('goninja') === 0) return 'goninja';
    return 'lvlup';
  }

  // Minutes after midnight in America/Chicago, so HH:MM sample times and
  // live ISO instants sort onto the same clock the card displays.
  function teachMinutes(startsAt) {
    var raw = String(startsAt || '');
    var clock = raw.match(/^(\d{1,2}):(\d{2})/);
    if (clock && raw.indexOf('T') < 0 && raw.length <= 8) return Number(clock[1]) * 60 + Number(clock[2]);
    var ms = Date.parse(raw);
    if (isNaN(ms)) return 24 * 60 + 59;
    try {
      var parts = new Intl.DateTimeFormat('en-US', {
        hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'America/Chicago',
      }).formatToParts(new Date(ms));
      var h = 0;
      var m = 0;
      parts.forEach(function (part) {
        if (part.type === 'hour') h = Number(part.value) % 24;
        if (part.type === 'minute') m = Number(part.value);
      });
      return h * 60 + m;
    } catch (err) {
      return 24 * 60 + 59;
    }
  }

  function teachTimeLabel(startsAt) {
    if (!startsAt) return '';
    var raw = String(startsAt);
    if (/^\d{1,2}:\d{2}/.test(raw) && raw.indexOf('T') < 0) return rules.prettyTime(raw.slice(0, 5));
    var ms = Date.parse(raw);
    if (isNaN(ms)) return '';
    try {
      return new Intl.DateTimeFormat('en-US', {
        hour: 'numeric', minute: '2-digit', timeZone: 'America/Chicago',
      }).format(new Date(ms));
    } catch (err) {
      return '';
    }
  }

  function sortTeachSlots(list) {
    list.sort(function (a, b) {
      var delta = teachMinutes(a.startsAt) - teachMinutes(b.startsAt);
      if (delta) return delta;
      return String(a.title || '').localeCompare(String(b.title || ''));
    });
  }

  function teachSlotHtml(slot) {
    var who = slot.instructor && String(slot.instructor).trim();
    var when = teachTimeLabel(slot.startsAt);
    var title = slot.title || 'Class';
    var detail = (when ? '<span class="teach-when">' + esc(when) + '</span> · ' : '') + esc(title);
    if (slot.status === 'cancelled') detail += ' · Cancelled';
    var name = who ? esc(who) : 'Unassigned';
    return '<li class="teach-slot' + (who ? '' : ' unassigned') + '"><strong class="teach-who">' + name + '</strong>' +
      '<span class="teach-meta">' + detail + '</span></li>';
  }

  function teachColumnHtml(school, slots) {
    var body = slots.length
      ? '<ol class="teach-slots">' + slots.map(teachSlotHtml).join('') + '</ol>'
      : '<p class="teach-empty">No classes</p>';
    return '<section class="teach-col' + (slots.length ? '' : ' is-empty') + '">' +
      '<header class="teach-col-head"><h4>' + esc(school.name) + '</h4></header>' + body + '</section>';
  }

  function teachingTodayHtml(slots) {
    var schools = teachColumnSchools().map(function (school) {
      return { id: school.id, name: school.name, brand: school.brand };
    });
    var byId = {};
    schools.forEach(function (school) { byId[school.id] = []; });
    var extraMap = {};
    (slots || []).forEach(function (slot) {
      var id = slot.locationId || '';
      if (byId[id]) {
        byId[id].push(slot);
        return;
      }
      if (!extraMap[id]) {
        var place = id ? uiLib.school(id) : null;
        var named = place && place.name && place.name !== id;
        extraMap[id] = {
          id: id,
          name: named ? place.name : (id ? id : 'No school'),
          brand: (place && place.brand) || (String(id).indexOf('goninja') === 0 ? 'goninja' : 'lvlup'),
        };
        schools.push(extraMap[id]);
        byId[id] = [];
      }
      byId[id].push(slot);
    });
    Object.keys(byId).forEach(function (id) { sortTeachSlots(byId[id]); });
    if (!schools.length) return '<p class="quiet">No classes on the board today for this scope.</p>';

    var lvlup = schools.filter(function (school) { return teachBrand(school) !== 'goninja'; });
    var ninja = schools.filter(function (school) { return teachBrand(school) === 'goninja'; });
    var both = lvlup.length && ninja.length;
    function group(label, rows, kind) {
      if (!rows.length) return '';
      var kicker = (both || rows.length > 1)
        ? '<p class="teach-kicker">' + esc(label) + '</p>'
        : '';
      var cols = rows.map(function (school) { return teachColumnHtml(school, byId[school.id] || []); }).join('');
      return '<section class="teach-brand' + (kind === 'goninja' ? ' teach-brand-ninja' : '') + '" aria-label="' + esc(label) + '">' +
        kicker + '<div class="teach-cols" data-cols="' + rows.length + '">' + cols + '</div></section>';
    }
    return '<div class="teach-board">' + group('LVLUP', lvlup, 'lvlup') + group('Go Ninja', ninja, 'goninja') + '</div>';
  }

  function hqSummarySection() {
    var summary = hqData();
    var slots = summary.classesToday || [];
    var teaching = teachingTodayHtml(slots);

    var fillEvents = hqFillEvents(summary.upcomingEvents || []);
    var events = fillEvents.slice(0, HQ_FILL_LIMIT);
    var eventRows = events.length ? events.map(function (ev) {
      var pct = ev.fill == null ? null : Math.round(ev.fill * 100);
      var cap = rules.eventBookedText(ev);
      var fillBar = pct == null ? '<span class="meta">' + esc(cap) + ' · ' + rules.eventRoomText(0) + '</span>'
        : '<div class="bar"><span style="width:' + Math.min(100, pct) + '%"></span></div><span class="meta">' + pct + '% full · ' + esc(cap) + '</span>';
      return '<div class="card ev-row"><div class="split"><strong>' + esc(ev.name) + '</strong><span class="badge">' + esc(rules.eventTypeLabel(ev.eventType)) + '</span></div>' +
        '<span class="meta">' + esc((ev.startsOn ? rules.prettyDate(ev.startsOn) + ' · ' : '') + uiLib.school(ev.locationId).name) + '</span>' + fillBar + '</div>';
    }).join('') : '<p class="quiet">No upcoming events in this scope.</p>';
    var eventMore = fillEvents.length > HQ_FILL_LIMIT
      ? '<p class="ev-fill-more-wrap"><a class="ev-fill-more" href="#events">View all events</a></p>'
      : '';

    return '<section class="hq-home" aria-label="Today at a glance">' +
      '<div class="teach-wrap"><h3 class="hq-sub">Teaching today</h3>' + teaching + '</div>' +
      birthdaysInClassHtml(summary) +
      '<h3 class="hq-sub">Upcoming events · fill</h3><div class="ev-list">' + eventRows + '</div>' + eventMore +
      '</section>';
  }

  function hqLaunchRow() {
    var social = socialData();
    var pending = (social.submissions || []).filter(function (s) { return s.status === 'pending_approval'; }).length;
    var pipe = pipelineData('leads');
    var leads = (pipe.counts && pipe.counts.leads) || 0;
    return '<div class="hq-launch">' +
      '<button type="button" class="hq-card" data-act="people-view" data-view="pipeline">' + uiLib.icon('users') + '<span><strong>Members pipeline</strong><span class="meta">' + leads + ' new leads</span></span></button>' +
      '<button type="button" class="hq-card" data-act="people-view" data-view="ads">' + uiLib.icon('chart') + '<span><strong>Ads</strong><span class="meta">Leads by campaign</span></span></button>' +
      '<button type="button" class="hq-card" data-act="hq-goto" data-target="proshop">' + uiLib.icon('bag') + '<span><strong>Pro shop</strong><span class="meta">Fulfillment &amp; stock</span></span></button>' +
      '<button type="button" class="hq-card" data-act="people-view" data-view="social">' + uiLib.icon('star') + '<span><strong>Social queue</strong><span class="meta">' + pending + ' awaiting approval</span></span></button>' +
      '<button type="button" class="hq-card" data-act="people-view" data-view="audience">' + uiLib.icon('message') + '<span><strong>Email audience</strong><span class="meta">Build a segment</span></span></button>' +
      '<button type="button" class="hq-card" data-act="people-view" data-view="reviews">' + uiLib.icon('star') + '<span><strong>Reviews</strong><span class="meta">Asks &amp; reputation</span></span></button>' +
      '<button type="button" class="hq-card" data-act="people-view" data-view="map">' + uiLib.icon('pin') + '<span><strong>Student map</strong><span class="meta">Where students live</span></span></button>' +
      '<button type="button" class="hq-card" data-act="people-view" data-view="funnel">' + uiLib.icon('chart') + '<span><strong>Conversion funnel</strong><span class="meta">Lead → trial → member</span></span></button>' +
      (canOpenSettings() ? '<button type="button" class="hq-card" data-act="people-view" data-view="settings">' + uiLib.icon('grid') + '<span><strong>Admin settings</strong><span class="meta">Staff, schools, settings</span></span></button>' : '') +
      '</div>';
  }

  function quickPunchCard() {
    var punch = deskState().punch;
    var clocked = punch && !punch.outAt;
    var elapsed = clocked ? formatElapsed(elapsedMs(punch, Date.now())) : 'Not clocked in';
    return '<div class="card punch-card"><div class="split"><div><p class="prod-kicker">Time clock</p>' +
      '<strong class="punch-time"' + (clocked ? ' id="shift-elapsed"' : '') + '>' + esc(elapsed) + '</strong>' +
      '<span class="meta">' + esc(clocked ? ((punch.onBreak ? 'On break' : 'On the clock') + ' · ' + uiLib.school(prodSchool()).name) : 'Quick punch · sample clock') + '</span></div>' +
      '<div class="punch-actions"><button type="button" class="big primary" data-act="go-shift" data-focus="clock">' + (clocked ? 'Open my shift' : 'Clock in') + '</button></div></div>' +
      '<p class="meta">Preview only. No staff-punch backend yet — the clock lives on this device.</p></div>';
  }

  /* ---- Members pipeline ---- */

  var PIPE_BUCKETS = [
    ['leads', 'Leads'],
    ['trials', 'Trials'],
    ['active', 'Active'],
    ['hold', 'On Hold'],
    ['canceled', 'Canceled'],
  ];
  /** Go Ninja sells sessions: nobody is on hold there, and nobody cancels. */
  function pipeStages() { return sideNow() === 'goninja' ? PIPE_BUCKETS.slice(0, 2) : PIPE_BUCKETS; }

  function pipeSampleRows(bucket) {
    var leads = [
      { kind: 'lead', id: 'lead-1', locationId: 'waunakee', pipelineStatus: 'new', name: 'Jordan Pierce', guardianName: 'Dana Pierce', childAge: '7', email: 'dana@example.test', source: 'lvlupma.com', sourceBadge: 'lvlupma.com', trialOn: null, createdAt: store.today },
      { kind: 'lead', id: 'lead-2', locationId: 'verona', pipelineStatus: 'new', name: 'Mia Calderon', guardianName: 'Rosa Calderon', childAge: '9', email: 'rosa@example.test', source: 'lvlupma.com', sourceBadge: 'lvlupma.com', trialOn: null, createdAt: store.today },
      { kind: 'lead', id: 'lead-3', locationId: 'eastmad', pipelineStatus: 'new', name: 'Theo Nguyen', guardianName: 'Lan Nguyen', childAge: '6', email: 'lan@example.test', source: 'walk-in', sourceBadge: 'walk-in', trialOn: null, createdAt: store.today },
      { kind: 'lead', id: 'lead-meta', locationId: 'waunakee', pipelineStatus: 'new', name: 'Avery Cole', guardianName: 'Jordan Cole', childAge: '8', email: 'jordan.cole@example.test', source: 'meta_ad', sourceBadge: 'Meta', trialOn: null, createdAt: store.today },
      { kind: 'lead', id: 'lead-google', locationId: 'verona', pipelineStatus: 'new', name: 'Riley Cho', guardianName: 'Sam Cho', childAge: '7', email: 'sam.cho@example.test', source: 'google_ad', sourceBadge: 'Google', trialOn: null, createdAt: store.today },
    ];
    var trials = [
      { kind: 'lead', id: 'trial-1', locationId: 'waunakee', pipelineStatus: 'trial_booked', name: 'Ella Brooks', guardianName: 'Sam Brooks', childAge: '8', email: 'sam@example.test', source: 'lvlupma.com', sourceBadge: 'lvlupma.com', trialOn: rules.addDays(store.today, 2), createdAt: store.today },
      { kind: 'lead', id: 'trial-2', locationId: 'goninjaW', pipelineStatus: 'trial_booked', name: 'Owen Reyes', guardianName: 'Pat Reyes', childAge: '5', email: 'pat@example.test', source: 'referral', sourceBadge: 'referral', trialOn: rules.addDays(store.today, 4), createdAt: store.today },
    ];
    var active = [
      { kind: 'member', id: 'mem-1', familyId: 'fam-1', locationId: 'waunakee', status: 'active', name: 'Riley Chen', programLabel: 'Songahm TKD', rankLabel: 'Gold belt', planName: 'Legacy', holdReason: null, holdResumeOn: null, cancelReason: null, canceledOn: null, statusChangedAt: store.today },
      { kind: 'member', id: 'mem-2', familyId: 'fam-2', locationId: 'verona', status: 'active', name: 'Casey Park', programLabel: 'Songahm TKD', rankLabel: 'Camo belt', planName: 'ADP', holdReason: null, holdResumeOn: null, cancelReason: null, canceledOn: null, statusChangedAt: store.today },
    ];
    var hold = [
      { kind: 'member', id: 'mem-3', familyId: 'fam-3', locationId: 'eastmad', status: 'hold', name: 'Avery Stone', programLabel: 'Songahm TKD', rankLabel: 'Orange belt', planName: 'Legacy', holdReason: 'injury', holdResumeOn: rules.addDays(store.today, 21), cancelReason: null, canceledOn: null, statusChangedAt: store.today },
    ];
    var canceled = [
      { kind: 'member', id: 'mem-4', familyId: 'fam-4', locationId: 'deforest', status: 'cancelled', name: 'Quinn Walsh', programLabel: 'Songahm TKD', rankLabel: 'White belt', planName: 'Monthly', holdReason: null, holdResumeOn: null, cancelReason: 'moved away', canceledOn: store.today, statusChangedAt: store.today },
    ];
    var all = { leads: leads, trials: trials, active: active, hold: hold, canceled: canceled };
    var rows = (all[bucket] || []).filter(function (row) { return inView(row.locationId) && sourceMatches(row); });
    return {
      status: bucket,
      counts: {
        leads: leads.filter(function (r) { return inView(r.locationId); }).length,
        trials: trials.filter(function (r) { return inView(r.locationId); }).length,
        active: active.filter(function (r) { return inView(r.locationId); }).length,
        hold: hold.filter(function (r) { return inView(r.locationId); }).length,
        canceled: canceled.filter(function (r) { return inView(r.locationId); }).length,
      },
      rows: rows,
      readOnly: true,
      live: false,
      sample: true,
    };
  }

  function pipelineData(bucket) {
    if (ui.pipelineLive && ui.pipelineLive.status === bucket && uiLib.dataMode() === 'live') return ui.pipelineLive;
    if (liveDesk()) {
      return { status: bucket, counts: pipelineCounts(), rows: [], readOnly: true, live: true, sample: false };
    }
    return pipeSampleRows(bucket);
  }

  /** Not asked for an instructor, so it waits until /v1/me has said who signed in. */
  function pullFamilyHolds() {
    if (window.CrmFamilyHolds && !ui.actorCoach) window.CrmFamilyHolds.loadList(moneyCtx());
  }

  function pullPipeline() {
    if (uiLib.dataMode() !== 'live' || !uiLib.token() || sideAsks()) { ui.pipelineLive = null; ui.pipelineWaiting = false; return; }
    // The event filter and the holds list are drawn on this page only. A pull for the count in the menu does not need them.
    if (sideNow() !== 'goninja' && ui.tab === 'people' && ui.peopleView === 'pipeline') pullPipelineEvents();
    if (ui.accountAnswered && ui.tab === 'people' && ui.peopleView === 'pipeline') pullFamilyHolds();
    var bucket = ui.pipelineBucket || 'leads';
    var scope = store.schoolScope || 'all';
    var q = scope === 'all' ? '' : '&locationId=' + encodeURIComponent(scope);
    var ev = ui.pipelineEventId
      ? '&eventId=' + encodeURIComponent(ui.pipelineEventId) +
        '&eventMode=' + encodeURIComponent(ui.pipelineEventMode || 'registered')
      : '';
    var src = ui.pipelineSource ? '&source=' + encodeURIComponent(ui.pipelineSource) : '';
    var leadList = bucket === 'leads' || bucket === 'trials';
    var find = leadList && String(ui.pipeQ || '').trim() ? '&q=' + encodeURIComponent(String(ui.pipeQ).trim()) : '';
    var sort = leadList && ui.pipeSort ? '&sort=' + encodeURIComponent(ui.pipeSort) : '';
    // The side of the page goes along, so LVLUP with every school chosen never lists a Go Ninja lead, and the reverse.
    var sideAsk = sideNow() === 'both' ? '' : '&side=' + encodeURIComponent(sideNow());
    var asked = askedFor();
    var turn = ui.pipelineTurn = (ui.pipelineTurn || 0) + 1;
    ui.pipelineWaiting = true;
    uiLib.api('/v1/members/pipeline?status=' + encodeURIComponent(bucket) + q + ev + src + find + sort + sideAsk).then(function (res) {
      if (asked !== askedFor()) {
        // A saved link asks before the login has said which school it has. Then this answer is for another place, so ask once more.
        if (turn === ui.pipelineTurn) { ui.pipelineWaiting = false; if (liveSignedIn()) pullPipeline(); }
        return;
      }
      // A newer question is on its way (somebody typed on, or another list of the same school was asked for). Only its answer is drawn.
      if (turn !== ui.pipelineTurn) return;
      ui.pipelineWaiting = false;
      if (res.ok && res.body && res.body.rows) {
        // Somebody is typing in the search box. The list under it is drawn again and the cursor stays where it was.
        var typing = (document.activeElement || {}).id === 'pipe-q';
        ui.pipelineLive = res.body; ui.pipelineError = '';
        if (typing) ui.holdScroll = true;
        render();
        var box = typing ? document.getElementById('pipe-q') : null;
        if (box && box.focus) { box.focus(); if (box.setSelectionRange) box.setSelectionRange(box.value.length, box.value.length); }
        return;
      }
      ui.pipelineLive = null;
      ui.pipelineError = 'This list did not load.' + (res.offline ? ' The CRM did not answer.' : '');
      if (liveDesk()) render();
    });
  }

  // Events for the registration-filter picker. Reuses the staff events list; cached
  // once per session. The picker only appears when there are events to pick, so in
  // sample/preview mode (no live events) the pipeline list behaves exactly as before.
  /** The events the list can be narrowed to: the chosen school's own, never a private lesson or a party, the next one first. */
  function pullPipelineEvents() {
    if (uiLib.dataMode() !== 'live' || !uiLib.token()) return;
    var bucket = ui.pipelineBucket || 'leads';
    var scope = store.schoolScope || 'all';
    var ask = ['for=' + (bucket === 'leads' || bucket === 'trials' ? 'leads' : 'members')].concat(sideQuery()).concat(scope === 'all' ? [] : ['locationId=' + encodeURIComponent(scope)]).join('&');
    if (ui.pipelineEventsKey === ask) return;
    ui.pipelineEventsKey = ask;
    ui.pipelineEvents = [];
    uiLib.api('/v1/leads/events?' + ask).then(function (res) {
      if (ui.pipelineEventsKey !== ask) return;
      if (!(res.ok && res.body && res.body.events)) return;
      ui.pipelineEvents = res.body.events;
      // An event of another school is not in this list, so it cannot keep hiding everybody.
      if (ui.pipelineEventId && !ui.pipelineEvents.some(function (ev) { return String(ev.id) === ui.pipelineEventId; })) { ui.pipelineEventId = ''; ui.pipelineLive = null; pullPipeline(); }
      render();
    });
  }

  // Transition buttons per bucket. These preview the gated POST and never charge.
  function pipeActions(row) {
    var btn = function (act, label) {
      return '<button type="button" class="big pipe-act" data-act="pipe-transition" data-tx="' + act + '" data-id="' + esc(row.id) + '">' + esc(label) + '</button>';
    };
    if (row.kind === 'lead') {
      if (liveDesk() && window.CrmFirstClass && window.CrmFirstClass.here(row.locationId)) {
        return window.CrmFirstClass.leadHtml(row, window.CrmFirstClass.canBook()) + (row.firstClass && row.firstClass.mark === 'here' ? '' : btn('convert', 'Enroll'));
      }
      if (row.pipelineStatus === 'trial_booked') return btn('convert', 'Convert to member');
      return btn('book-trial', 'Book a trial') + btn('convert', 'Convert');
    }
    if (row.cancelsOn) {
      return (row.familyHold ? '' : row.status === 'hold' ? btn('resume', 'Resume') : row.status === 'active' ? btn('hold', 'Place on hold') : '') +
        (row.cancelsOn > store.today ? btn('keep', 'Keep the membership') : '') + btn('cancel', 'Change last day');
    }
    if (row.status === 'active') return btn('hold', 'Place on hold') + btn('cancel', 'Cancel');
    // The family's own hold is changed on that hold, on the student's profile.
    if (row.familyHold) return btn('cancel', 'Cancel membership');
    if (row.status === 'hold') return btn('resume', 'Resume');
    return btn('reactivate', 'Reactivate');
  }

  function pipeCard(row) {
    var badge = row.kind === 'lead'
      ? '<span class="badge origin">' + esc(row.sourceBadge || 'lvlupma.com') + '</span>'
      : '';
    var sub = row.kind === 'lead'
      ? (row.guardianName ? row.guardianName + (row.childAge ? ' · age ' + row.childAge : '') : '') + (row.trialOn && !row.firstClass ? ' · trial ' + rules.prettyDate(row.trialOn) : '')
      : (row.cancelsOn ? 'Ends ' + rules.prettyDate(row.cancelsOn) + ' · ' : '') + (row.programLabel || 'Member') + (row.rankLabel ? ' · ' + row.rankLabel : '') +
        (row.familyHold ? ' · placed online by the family' : '') + (row.holdResumeOn ? ' · resumes ' + rules.prettyDate(row.holdResumeOn) : '') +
        (row.cancelReason ? ' · ' + row.cancelReason : '');
    return '<article class="card pipe-card' + (ui.leadPick === row.id ? ' on' : '') + '" data-act="lead-pick" data-kind="' + (row.kind === 'lead' ? 'lead' : 'member') + '" data-id="' + esc(row.id) + '"><div class="split">' + (row.kind === 'lead' && leadDesk() ? '<button type="button" class="pipe-name" data-act="lead-pick" data-kind="lead" data-id="' + esc(row.id) + '"><strong>' + esc(row.name) + '</strong></button>' : '<strong>' + esc(row.name) + '</strong>') + badge + '</div>' +
      '<span class="meta">' + esc(uiLib.school(row.locationId).name + (sub ? ' · ' + sub : '')) + '</span>' + (row.asks && window.CrmWebAsks ? window.CrmWebAsks.leadHtml(webCtx(), row) : '') +
      (row.kind === 'lead' && window.CrmReferrals ? window.CrmReferrals.leadHtml(row) : '') +
      (ui.pipeStep && ui.pipeStep.id === row.id && window.CrmPipeStep ? window.CrmPipeStep.html(esc, ui, row.id, store.today) : '<div class="pipe-actions">' + pipeActions(row) + '</div>') + '</article>';
  }

  function pipelineView() {
    var bucket = pipeStages().some(function (b) { return b[0] === ui.pipelineBucket; }) ? ui.pipelineBucket : 'leads';
    var data0 = pipelineData(bucket);
    var counts = data0.counts || {};
    var chips = pipeStages().map(function (b) {
      var on = b[0] === bucket;
      var n = counts[b[0]];
      return '<button type="button" class="chip' + (on ? ' on' : '') + '" data-act="pipe-bucket" data-bucket="' + b[0] + '" aria-pressed="' + (on ? 'true' : 'false') + '">' +
        esc(b[1]) + (typeof n === 'number' ? ' <span class="chip-count">' + n + '</span>' : '') + '</button>';
    }).join('');
    // Only what the server listed for this stage, school and filter. A lead opened from Find has its own profile,
    // and is never put on top of a list it does not belong to: that made the count and the filters wrong.
    var rows = (data0.rows || []);
    var waiting = liveDesk() && !(ui.pipelineLive && ui.pipelineLive.status === bucket);
    var body = waiting ? (ui.pipelineError ? tryAgainHtml(ui.pipelineError, 'retry-pipeline') : '<p class="quiet">Loading…</p>')
      : rows.length ? rows.map(pipeCard).join('') : bucket === 'hold' && liveDesk() && !ui.actorCoach && window.CrmFamilyHolds && window.CrmFamilyHolds.listed() ? '<p class="quiet">No one is on hold today.</p>' : liveDesk() && (bucket === 'leads' || bucket === 'trials') && (String(ui.pipeQ || '').trim() || ui.pipelineSource) ? '<p class="quiet">Nobody here matches. Clear the search or pick All sources.</p>'
      : '<p class="quiet">No one in this stage' + (liveDesk() ? '' : ' for this scope') + '.</p>';
    var flow = sideNow() === 'goninja' ? '' : '<p class="pipe-flow meta">Leads → Trials → Active → On Hold / Canceled</p>';
    return hqBackNav('pipeline') +
      '<h1>' + (sideNow() === 'goninja' ? 'Leads' : 'Members pipeline') + '</h1><p class="lede">' + (sideNow() === 'goninja' ? 'New families, from the first call to the first visit. Nothing on this page charges a card.' : liveDesk() ? 'Everyone from first call to member, by stage. Nothing on this page charges a card.' : 'Lead to member, by stage. Leads carry the origin badge. Transitions preview the gated flow — nothing charges.') + '</p>' +
      flow +
      '<div class="chips pipe-buckets" role="tablist" aria-label="Pipeline stage">' + chips + '</div>' +
      (liveDesk() && (bucket === 'leads' || bucket === 'trials') && !ui.actorCoach ? '<div class="profile-actions"><button type="button" class="big primary" data-act="add-lead">Add a lead</button></div>' : '') +
      pipeTools(bucket) +
      pipeSourceFilter() +
      pipeEventFilter() +
      (liveDesk() && window.CrmFamilyHolds && !ui.actorCoach ? window.CrmFamilyHolds.listHtml(moneyCtx(), bucket) : '') +
      '<div class="stack pipe-list">' + body + '</div>' +
      // The Ads page is not on the Go Ninja side, so its table is here.
      (sideNow() === 'goninja' && window.CrmWebAsks ? window.CrmWebAsks.sourcesHtml(webCtx()) : '');
  }

  function sourceMatches(row) {
    var filter = ui.pipelineSource || '';
    if (!filter) return true;
    var source = String(row.source || '');
    if (filter === 'meta') return source === 'meta_ad' || source === 'facebook' || source === 'meta';
    if (filter === 'google') return source === 'google_ad' || source === 'google' || source === 'google_ads';
    if (filter === 'website') return source === 'lvlupma.com' || source === 'website' || source.indexOf('form:') === 0 || source.indexOf('web') === 0 || ['goninja.net', 'chat', 'free-guide', 'booking-backup'].indexOf(source) >= 0;
    return source === filter;
  }

  /** Search and sort above Leads and Trials. The server searches and sorts, so the list is right past the first page too. */
  function pipeTools(bucket) {
    if (!liveDesk() || (bucket !== 'leads' && bucket !== 'trials')) return '';
    var sorts = [['', 'Newest first'], ['oldest', 'Oldest first'], ['name', 'Name'], ['next', 'Next step']];
    return '<div class="pipe-tools"><label>Search<input id="pipe-q" type="search" autocomplete="off" placeholder="' + (ui.actorCoach ? 'Name or parent' : 'Name, parent, email or phone') + '" value="' + esc(ui.pipeQ || '') + '"></label>' +
      '<label>Sort by<select id="pipe-sort">' + sorts.map(function (opt) {
        return '<option value="' + opt[0] + '"' + ((ui.pipeSort || '') === opt[0] ? ' selected' : '') + '>' + esc(opt[1]) + '</option>';
      }).join('') + '</select></label></div>' +
      // Go Ninja sells sessions and has no first classes, so that link is for LVLUP only.
      '<div class="chips ll-links">' + (sideNow() === 'goninja' ? '' : '<a class="chip" href="#first-classes">First classes coming up</a>') + (ui.actorCoach ? '' : '<a class="chip" href="#lead-duplicates">Possible duplicates</a>') + '</div>';
  }

  function pipeSourceFilter() {
    var options = [['', 'All sources'], ['meta', 'Meta'], ['google', 'Google'], ['website', 'Website']].concat(liveDesk() ? [['desk', 'Front desk'], ['gymdesk', 'GymDesk']] : []);
    var chips = options.map(function (opt) {
      var on = (ui.pipelineSource || '') === opt[0];
      return '<button type="button" class="chip' + (on ? ' on' : '') + '" data-act="pipe-source" data-source="' + esc(opt[0]) + '" aria-pressed="' + (on ? 'true' : 'false') + '">' + esc(opt[1]) + '</button>';
    }).join('');
    return '<div class="chips" role="group" aria-label="Lead source">' + chips +
      '<button type="button" class="chip" data-act="people-view" data-view="ads">Ads report</button></div>';
  }

  function adsSample() {
    return {
      sample: true,
      rows: [
        { locationId: 'waunakee', source: 'meta_ad', campaign: 'summer-trial', leads: 4, trials: 2, showed: 1, enrolled: 1 },
        { locationId: 'verona', source: 'google_ad', campaign: 'verona-search', leads: 3, trials: 1, showed: 1, enrolled: 0 },
        { locationId: 'eastmad', source: 'meta_ad', campaign: 'east-trial', leads: 2, trials: 1, showed: 0, enrolled: 0 },
        { locationId: 'deforest', source: 'google_ad', campaign: 'deforest-search', leads: 1, trials: 0, showed: 0, enrolled: 0 },
        { locationId: 'goninjaW', source: 'meta_ad', campaign: 'ninja-waunakee', leads: 2, trials: 1, showed: 1, enrolled: 0 },
        { locationId: 'goninjaV', source: 'google_ad', campaign: 'ninja-verona', leads: 1, trials: 1, showed: 0, enrolled: 0 },
      ],
    };
  }

  function pullAds() {
    if (uiLib.dataMode() !== 'live' || !uiLib.token()) { ui.adsLive = null; return; }
    var scope = store.schoolScope || 'all';
    var q = scope === 'all' ? '' : '?locationId=' + encodeURIComponent(scope);
    var asked = askedFor();
    uiLib.api('/v1/ads/report' + q).then(function (res) {
      if (asked !== askedFor()) return;
      if (res.ok && res.body && res.body.rows) { ui.adsLive = res.body; ui.adsError = ''; }
      else { ui.adsLive = null; ui.adsError = res.status === 403 ? 'Your login cannot open this report.' : 'This report did not load.'; }
      render();
    });
  }

  function adsReportView() {
    var live = uiLib.dataMode() === 'live' && uiLib.token() && ui.adsLive && ui.adsLive.rows;
    var data0 = live ? ui.adsLive : liveDesk() ? { rows: [] } : adsSample();
    var rows = (data0.rows || []).filter(function (row) { return inView(row.locationId); });
    var body = rows.length
      ? '<table class="funnel-table"><thead><tr><th>School</th><th>Source</th><th>Campaign</th><th>Leads</th><th>Trials booked</th><th>Showed</th><th>Enrolled</th></tr></thead><tbody>' +
        rows.map(function (row) {
          var badge = row.source === 'google_ad' ? 'Google' : row.source === 'meta_ad' ? 'Meta' : (row.source || '');
          return '<tr><td>' + esc(uiLib.school(row.locationId).name) + '</td><td><span class="badge origin">' + esc(badge) + '</span></td><td>' +
            esc(row.campaign || '(none)') + '</td><td>' + Number(row.leads || 0) + '</td><td>' + Number(row.trials || 0) + '</td><td>' +
            Number(row.showed || 0) + '</td><td>' + Number(row.enrolled || 0) + '</td></tr>';
        }).join('') + '</tbody></table>'
      : liveDesk() && !live ? (ui.adsError ? tryAgainHtml(ui.adsError, 'retry-ads') : '<p class="quiet">Loading…</p>')
      : '<p class="quiet">No leads from ads yet.</p>';
    var settings = isAdminStaff()
      ? '<section class="card"><h2>Ad settings</h2><p class="meta">' + (liveDesk() ? 'The account numbers Meta and Google use to count leads. Only fill in what you want to change.' : 'Pixel and Google Ads ids only. Tokens stay in Worker secrets. Saving is off until ADS_SETTINGS_WRITE_ENABLED is 1.') + '</p>' +
        '<label>School<select id="ads-school">' +
          ['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV'].map(function (id) {
            return '<option value="' + esc(id) + '">' + esc(uiLib.school(id).name) + '</option>';
          }).join('') +
        '</select></label>' +
        '<label>Meta pixel id<input id="ads-pixel" inputmode="numeric" autocomplete="off"></label>' +
        '<label>Meta page id<input id="ads-page" inputmode="numeric" autocomplete="off"></label>' +
        '<label>Google customer id<input id="ads-customer" inputmode="numeric" autocomplete="off"></label>' +
        '<label>Google lead action<input id="ads-lead-action" inputmode="numeric" autocomplete="off"></label>' +
        '<label>Google trial action<input id="ads-trial-action" inputmode="numeric" autocomplete="off"></label>' +
        '<label>Google enroll action<input id="ads-enroll-action" inputmode="numeric" autocomplete="off"></label>' +
        '<label>Enrollment value, cents<input id="ads-value" inputmode="numeric" autocomplete="off"></label>' +
        '<button type="button" class="big" data-act="ads-settings-save">Save settings</button></section>'
      : '';
    return hqBackNav('ads') +
      '<h1>Ads</h1><p class="lede">Leads, trials booked, showed, and enrolled, by source and campaign.' + (liveDesk() ? '' : ' Sample figures until the live report loads.') + '</p>' +
      '<div class="funnel-table-wrap">' + body + '</div>' + (window.CrmWebAsks ? window.CrmWebAsks.sourcesHtml(webCtx()) : '') + settings;
  }

  // Event-registration segment control: pick an event, then show only students who
  // HAVE or HAVE NOT registered for it. Only rendered when live events exist to pick,
  // so the default (no control, all students) is unchanged in sample/preview mode.
  function pipeEventFilter() {
    var all = sideNow() === 'goninja' ? [] : ui.pipelineEvents || [];
    if (!all.length) return '';
    var several = (store.schoolScope || 'all') === 'all';
    var labelOf = function (ev) {
      var when = String(ev.startsOn || ev.starts_on || '').slice(0, 10);
      return (ev.name || 'Event') + (when ? ' · ' + rules.prettyDate(when) : '') + (several && ev.school ? ' · ' + ev.school : '');
    };
    // What is typed narrows the list. The event that is picked stays in it.
    var typed = String(ui.pipeEventQ || '').trim().toLowerCase();
    var events = all.filter(function (ev) { return !typed || String(ev.id) === ui.pipelineEventId || labelOf(ev).toLowerCase().indexOf(typed) >= 0; });
    var searchBox = all.length > 8 || typed
      ? '<label>Find an event<input id="pipe-event-q" type="search" autocomplete="off" placeholder="Name of the event" value="' + esc(ui.pipeEventQ || '') + '"></label>'
      : '';
    var eventOpts = [['', typed ? events.length + (events.length === 1 ? ' event matches' : ' events match') : 'All students (no event filter)']].concat(events.map(function (ev) {
      return [String(ev.id), labelOf(ev)];
    }));
    var opt = function (o, value) {
      return '<option value="' + esc(o[0]) + '"' + (o[0] === value ? ' selected' : '') + '>' + esc(o[1]) + '</option>';
    };
    var eventSelect = '<label>Event<select id="pipe-event">' +
      eventOpts.map(function (o) { return opt(o, ui.pipelineEventId || ''); }).join('') + '</select></label>';
    var modeSelect = ui.pipelineEventId
      ? '<label>Show<select id="pipe-event-mode">' +
          [['registered', 'Registered for it'], ['not_registered', 'Not registered']]
            .map(function (o) { return opt(o, ui.pipelineEventMode || 'registered'); }).join('') +
        '</select></label>'
      : '';
    return '<section class="card pipe-event-filter"><div class="aud-grid">' + searchBox + eventSelect + modeSelect + '</div>' +
      '<p class="meta">Filters the listed students only. Stage counts above stay totals.</p></section>';
  }

  /* ---- Social posting (Growth → marketing) ---- */

  function socialSample() {
    return {
      enabled: false,
      posts: false,
      sample: true,
      submissions: [
        { id: 'sub-1', brand: 'lvlup', uploader: 'Alex Sample', mediaRef: 'media/belt-test-01.jpg', mediaRefs: ['media/belt-test-01.jpg'], editedMediaRef: null, caption: 'Gold belt test — proud of this crew!', note: 'Belt test Saturday, Waunakee.', status: 'pending_approval', scheduleAt: null, createdAt: store.today, updatedAt: store.today, posted: false },
        { id: 'sub-2', brand: 'goninja', uploader: 'Harper Sample', mediaRef: 'media/ninja-obstacle.mp4', mediaRefs: ['media/ninja-obstacle.mp4'], editedMediaRef: null, caption: 'Friday obstacle course highlights', note: '', status: 'uploaded', scheduleAt: null, createdAt: store.today, updatedAt: store.today, posted: false },
        { id: 'sub-3', brand: 'lvlup', uploader: 'Ellis Sample', mediaRef: 'media/parents-night.jpg', mediaRefs: ['media/parents-night.jpg'], editedMediaRef: null, caption: 'Parents night out was a blast', note: 'Tag the location', status: 'approved', scheduleAt: rules.addDays(store.today, 1), createdAt: store.today, updatedAt: store.today, posted: false },
      ],
    };
  }

  function socialData() {
    if (ui.socialLive && uiLib.dataMode() === 'live') return ui.socialLive;
    return socialSample();
  }

  function pullSocial() {
    if (uiLib.dataMode() !== 'live' || !uiLib.token()) { ui.socialLive = null; return; }
    uiLib.api('/v1/social/submissions').then(function (res) {
      if (res.ok && res.body && res.body.submissions) { ui.socialLive = res.body; render(); }
      else ui.socialLive = null;
    });
  }

  var SOCIAL_STATUS = {
    uploaded: 'Uploaded', editing: 'In Grok edit', pending_approval: 'Pending approval',
    approved: 'Approved', scheduled: 'Scheduled', posted: 'Posted', rejected: 'Rejected',
  };

  function isAdminStaff() {
    if (uiLib.dataMode() === 'live') return ui.allowedSchools == null; // admins have null scope
    return true; // sample desk previews the owner (MM) approval controls
  }

  function socialCardRow(sub) {
    var isVideo = /\.(mp4|mov|webm)$/i.test(sub.mediaRef || '');
    var thumb = '<span class="social-thumb">' + uiLib.icon(isVideo ? 'play' : 'star') + '</span>';
    var statusLabel = SOCIAL_STATUS[sub.status] || sub.status;
    var canApprove = isAdminStaff() && sub.status === 'pending_approval';
    var approve = canApprove
      ? '<div class="pipe-actions"><button type="button" class="big primary" data-act="social-approve" data-id="' + esc(sub.id) + '" data-decision="approve">Approve</button>' +
        '<button type="button" class="big" data-act="social-approve" data-id="' + esc(sub.id) + '" data-decision="reject">Reject</button></div>'
      : (sub.status === 'uploaded' ? '<div class="pipe-actions"><button type="button" class="big" data-act="social-send" data-id="' + esc(sub.id) + '">Send for approval</button></div>' : '');
    return '<article class="card social-card">' + thumb +
      '<div class="social-body"><div class="split"><strong>' + esc(sub.caption || '(no caption)') + '</strong>' +
      '<span class="badge ' + (sub.brand === 'goninja' ? 'goninja' : 'lvlup') + '">' + esc(brandLabel(sub.brand)) + '</span></div>' +
      '<span class="meta">' + esc((sub.uploader || 'Staff') + ' · ' + statusLabel + (sub.scheduleAt ? ' · ' + rules.prettyDate(sub.scheduleAt) : '')) + '</span>' +
      (sub.note ? '<p class="meta social-note">' + esc(sub.note) + '</p>' : '') +
      approve + '</div></article>';
  }

  function socialView() {
    var data0 = socialData();
    var subs = (data0.submissions || []).filter(function (sub) {
      return ui.socialFilter === 'all' || sub.status === ui.socialFilter;
    });
    var tabBtn = function (id, label) {
      return '<button type="button" role="tab" class="' + (ui.socialTab === id ? 'on' : '') + '" data-act="social-tab" data-tab="' + id + '" aria-selected="' + (ui.socialTab === id ? 'true' : 'false') + '">' + esc(label) + '</button>';
    };
    var brands = ['LVLUP', 'GO NINJA'].map(function (b) {
      var on = ui.socialBrand === b;
      return '<button type="button" class="chip' + (on ? ' on' : '') + '" data-act="social-brand" data-brand="' + esc(b) + '" aria-pressed="' + (on ? 'true' : 'false') + '">' + esc(b) + '</button>';
    }).join('');
    var upload = '<section class="card social-upload"><h2>Capture content</h2><p class="meta">Upload a photo or video reference for the marketing bot. Nothing posts — the owner approves first.</p>' +
      '<div class="chips" role="group" aria-label="Brand">' + brands + '</div>' +
      '<label>Media reference<input id="social-media" placeholder="media/belt-test-01.jpg" autocomplete="off" value="' + esc(ui.socialMedia) + '"></label>' +
      '<p class="meta">A storage path or URL — not the file bytes. Up to 20 references.</p>' +
      '<label>Caption<textarea id="social-caption" placeholder="Gold belt test — proud of this crew!">' + esc(ui.socialCaption) + '</textarea></label>' +
      '<label>Context, optional<textarea id="social-context" placeholder="Student names, the event, why the moment matters (max 1000 chars)">' + esc(ui.socialContext) + '</textarea></label>' +
      '<button type="button" class="big primary" data-act="social-upload">Add to the queue</button></section>';
    var filters = [['all', 'All'], ['uploaded', 'Uploaded'], ['pending_approval', 'Pending'], ['approved', 'Approved'], ['posted', 'Posted']].map(function (f) {
      var on = ui.socialFilter === f[0];
      return '<button type="button" class="chip' + (on ? ' on' : '') + '" data-act="social-filter" data-id="' + f[0] + '">' + esc(f[1]) + '</button>';
    }).join('');
    var queue = '<section class="social-queue"><div class="chips">' + filters + '</div>' +
      (subs.length ? subs.map(socialCardRow).join('') : '<p class="quiet">Nothing in this filter.</p>') + '</section>';
    return hqBackNav('social') +
      '<h1>Social &amp; content</h1><p class="lede">Staff upload moments; the owner approves before anything posts. All gated — nothing is published.</p>' +
      '<div class="segment cols-2" role="tablist" aria-label="Social">' + tabBtn('upload', 'Upload') + tabBtn('queue', 'Approval queue') + '</div>' +
      (ui.socialTab === 'queue' ? queue : upload);
  }

  /* ---- Segmented email recipient picker + basket ---- */

  var AUD_PROGRAMS = [['taekwondo', 'Taekwondo'], ['mini_tigers', 'Mini Tigers'], ['tigers', 'Tigers'], ['leadership', 'ADP'], ['goninja', 'Go Ninja']];
  var BELT_ORDER = ['White', 'Orange', 'Yellow', 'Camo', 'Green', 'Purple', 'Blue', 'Brown', 'Red', 'Red / Black', 'Black belt'];

  /** "Blue - Decided" and "Blue - Recommended" are both Blue. Every degree is Black belt. */
  function beltGroup(name) {
    var text = String(name || '').replace(/\s+-\s+(recommended|decided).*$/i, '').trim();
    return /degree|^black( belt)?$/i.test(text) ? 'Black belt' : text;
  }

  /** What the students of the chosen school really have, so no choice is missing and none finds nobody. */
  function liveAudOptions() {
    var codes = {};
    var belts = {};
    audStudents().forEach(function (s) {
      if (s.row.status !== 'active') return;
      if (s.program) codes[s.program] = true;
      if (s.rank) belts[s.rank] = true;
    });
    if (ui.audProgram !== 'all') codes[ui.audProgram] = true;
    if (ui.audRank !== 'all') belts[ui.audRank] = true;
    function place(name) { var at = BELT_ORDER.indexOf(name); return at < 0 ? BELT_ORDER.length : at; }
    return {
      programs: [['all', 'All programs']].concat(AUD_PROGRAMS.filter(function (row) { return codes[row[0]] && (sideNow() !== 'goninja' || row[0] === 'goninja'); })),
      ranks: [['all', 'All ranks']].concat(Object.keys(belts).sort(function (a, b) { return place(a) - place(b) || a.localeCompare(b); }).map(function (name) { return [name, name]; })),
    };
  }

  function audOptions() {
    if (liveDesk()) return liveAudOptions();
    return {
      programs: [['all', 'All programs'], ['songahm', 'Songahm TKD'], ['fitboxing', 'Fitboxing'], ['mini-tigers', 'Mini Tigers'], ['go-ninja', 'Go Ninja']],
      ranks: [['all', 'All ranks'], ['white', 'White'], ['orange', 'Orange'], ['camo', 'Camo'], ['green', 'Green'], ['gold', 'Gold'], ['black', 'Black']],
    };
  }

  function audStudents(everySchool) {
    if (liveDesk()) ensureLiveMembers();
    return deskPeople().filter(function (row) {
      if (!row || row.role === 'parent' || !inSide(memberSchoolId(row))) return false;
      if (everySchool) return maySeeSchool(memberSchoolId(row));
      if (!inView(memberSchoolId(row))) return false;
      if (ui.audSchool && ui.audSchool !== 'all' && memberSchoolId(row) !== ui.audSchool) return false;
      return true;
    }).map(function (row) {
      var names = memberNameParts(row);
      return {
        memberId: row.id,
        name: names.name || 'Student',
        locationId: memberSchoolId(row),
        program: liveDesk() ? row.programCode : row.program,
        rank: liveDesk() ? beltGroup(row.rankName) : row.belt,
        age: row.age,
        familyName: row.familyName || row.familyLast || names.last,
        guardianName: row.guardianName || '',
        schoolName: (uiLib.school(memberSchoolId(row)) || {}).name || '',
        row: row,
      };
    });
  }

  function audStudentMatches(student, query) {
    if (!String(query || '').trim()) return true;
    if (student.row && memberMatchesQuery(student.row, query)) return true;
    return uiLib.nameFinds([student.name, student.familyName, student.guardianName, student.schoolName].join(' '), query);
  }

  /** The one school of the message box, or 'all'. "Search all schools" counts for the words it was pressed for. */
  function composeWide() { return !!ui.audWide && ui.audWide === (ui.audQuery || '').trim(); }
  function composePlace() { return composeWide() ? 'all' : ui.audSchool && ui.audSchool !== 'all' ? ui.audSchool : currentScope() || 'all'; }
  /** New Message also finds leads and trials while the switch is on, for a login that works with leads. */
  function composeLeads() { return liveDesk() && liveSignedIn() && !!window.CrmTools && window.CrmTools.flag('message_leads') && ui.mayEnroll !== false; }
  function composeSearch() { return studentSearch('compose', ui.audQuery, { place: composePlace(), side: sideNow(), leads: composeLeads() }); }
  /** "Send to a number or address": one typed recipient, for a school lead or an owner while the switch is on. The server checks again. */
  function typedAllowed() { return liveDesk() && liveSignedIn() && !!window.CrmTools && window.CrmTools.flag('message_typed_recipient') && ui.mayCancelClass === true; }
  function composeTyped() { return typedAllowed() && ui.msgTyped ? ui.msgTyped : null; }
  /** The school a typed message is sent from: the one the page is on, or the one picked here. */
  function typedSchool() {
    var here = composePlace();
    if (here && here !== 'all') return here;
    var picked = (ui.msgTyped && ui.msgTyped.school) || '';
    return previewSchools().some(function (row) { return row.id === picked && inSide(row.id); }) ? picked : '';
  }
  function composeTypedHtml(isText) {
    var typed = ui.msgTyped;
    var here = composePlace();
    var from = here && here !== 'all'
      ? '<p class="meta">Sent from ' + esc(uiLib.school(here).name) + '.</p>'
      : '<label>Send from<select id="msg-typed-school"><option value="">Choose a school</option>' + previewSchools().filter(function (row) { return inSide(row.id); }).map(function (row) {
        return '<option value="' + esc(row.id) + '"' + (row.id === typedSchool() ? ' selected' : '') + '>' + esc(row.name) + '</option>';
      }).join('') + '</select></label>';
    return '<div class="msg-typed"><label>' + (isText ? 'Mobile number' : 'Email address') +
      '<input id="msg-typed" autocomplete="off" autocapitalize="off" spellcheck="false" inputmode="' + (isText ? 'tel' : 'email') + '" placeholder="' + (isText ? 'All ten digits' : 'One email address') + '" value="' + esc(typed.value || '') + '"></label>' +
      from +
      '<p class="meta">One ' + (isText ? 'number' : 'address') + ' at a time. You see it again before anything sends. If they opted out, it does not send.</p>' +
      '<button type="button" class="big" data-act="msg-typed-off">Pick students instead</button></div>';
  }
  /** "Lead" or "Trial" next to a name, so nobody takes a lead for a student. Nothing for a student who trains. */
  function composeTag(s) {
    if (!composeLeads()) return '';
    if (s.kind === 'lead') return s.status === 'new' ? 'Lead' : 'Trial';
    return (s.status || (s.row && s.row.status)) === 'trial' ? 'Trial' : '';
  }

  var PICKS = 12;
  /** The nearest names first, so the ones left out are never the ones that were typed. */
  function composePickStudents() {
    var q = (ui.audQuery || '').trim();
    var local = audStudents(composeWide()).filter(function (s) { return audStudentMatches(s, q); });
    if (!q) return local.slice(0, PICKS);
    local.forEach(function (s) { s.far = nameFar(s.row, q); });
    var seen = {};
    local.forEach(function (s) { seen[s.memberId] = s; });
    searchRows(composeSearch()).forEach(function (hit) {
      // The server found the parent, which the loaded roster does not have.
      if (seen[hit.id]) { seen[hit.id].far = Math.min(seen[hit.id].far, 2); return; }
      local.push({
        memberId: hit.id,
        name: hit.title,
        locationId: hit.locationId,
        program: hit.program || '',
        rank: '',
        familyName: hit.familyName || '',
        guardianName: '',
        schoolName: hit.schoolName || '',
        kind: hit.kind,
        status: hit.status,
        far: nameFar({ name: hit.title }, q) < 2 ? 1 : 2,
      });
    });
    local.sort(function (a, b) { return a.far - b.far; });
    ui.audMore = local.length > PICKS || composeSearch().more;
    return local.slice(0, PICKS);
  }

  /** Under the names: that there are more, or why there are none. */
  function composePicksNote(count) {
    var q = (ui.audQuery || '').trim();
    if (!liveDesk() || q.length < 2) return count ? '' : '<p class="quiet">No match.</p>';
    var asked = composeSearch().state;
    var leads = composeLeads();
    if (asked === 'error') return tryAgainHtml(leads ? 'The search did not load, so some students or leads may be missing.' : 'The search did not load, so some students may be missing.', 'aud-again');
    if (count) return ui.audMore ? '<p class="quiet">' + (leads ? 'More people match. Type more of the name.' : 'More students match. Type more of the name.') + '</p>' : '';
    if (asked === 'loading') return '<p class="quiet" role="status">Looking…</p>';
    var place = composePlace();
    return '<p class="quiet">' + (leads ? 'No student or lead matches' : 'No student matches') + (place === 'all' ? '' : ' at ' + esc(uiLib.school(place).name)) + '.</p>' + (place !== 'all' && severalSchools() ? everySchoolButton('aud-everywhere') : '');
  }

  function audResolveSample() {
    var q = (ui.audQuery || '').trim().toLowerCase();
    var ageMin = ui.audAgeMin ? Number(ui.audAgeMin) : null;
    var ageMax = ui.audAgeMax ? Number(ui.audAgeMax) : null;
    var matched = audStudents().filter(function (s) {
      if (liveDesk()) {
        // These rows can be sent to for real. Leave out anyone the filter cannot confirm.
        if (!s.row || s.row.status !== 'active') return false;
        if ((ageMin != null || ageMax != null) && (s.age == null || s.age === '' || isNaN(Number(s.age)))) return false;
      }
      if (liveDesk()) {
        if (ui.audProgram !== 'all' && s.program !== ui.audProgram) return false;
        if (ui.audRank !== 'all' && s.rank !== ui.audRank) return false;
      } else {
        if (ui.audProgram !== 'all' && String(s.program || '').toLowerCase().indexOf(ui.audProgram) < 0) return false;
        if (ui.audRank !== 'all' && String(s.rank || '').toLowerCase().indexOf(ui.audRank) < 0) return false;
      }
      if (ageMin != null && !isNaN(ageMin) && Number(s.age) < ageMin) return false;
      if (ageMax != null && !isNaN(ageMax) && Number(s.age) > ageMax) return false;
      if (q && !audStudentMatches(s, q)) return false;
      return true;
    });
    var basketIds = {};
    ui.basket.forEach(function (b) { basketIds[b.memberId] = true; });
    var union = matched.slice();
    ui.basket.forEach(function (b) {
      if (!matched.some(function (m) { return m.memberId === b.memberId; })) union.push(b);
    });
    return {
      counts: { matched: matched.length, members: union.length, willSend: union.length, suppressed: 0 },
      sample: union.slice(0, 8).map(function (s) { return { memberId: s.memberId, email: s.name }; }),
      truncated: union.length > 8,
      sent: false,
      _matched: matched,
      _isSample: true,
    };
  }

  function composeFilterChips(act, current, list) {
    return '<div class="chips compose-filters" role="group">' + list.map(function (o) {
      var on = String(current) === String(o[0]);
      return '<button type="button" class="chip' + (on ? ' on' : '') + '" data-act="' + act + '" data-id="' + esc(o[0]) + '" aria-pressed="' + (on ? 'true' : 'false') + '">' + esc(o[1]) + '</button>';
    }).join('') + '</div>';
  }

  function composeFormHtml(mode) {
    var opts = audOptions();
    var sel = function (id, value, list) {
      return '<select id="' + id + '">' + list.map(function (o) {
        return '<option value="' + esc(o[0]) + '"' + (o[0] === value ? ' selected' : '') + '>' + esc(o[1]) + '</option>';
      }).join('') + '</select>';
    };
    var preview = ui.audPreview || audResolveSample();
    var students = composePickStudents();
    var rosterStatus = liveDesk() ? liveRosterStatusHtml() : '';
    var inBasket = {};
    ui.basket.forEach(function (b) { inBasket[b.memberId] = true; });
    var pickRows = students.map(function (s) {
      var on = inBasket[s.memberId];
      var tag = composeTag(s);
      return '<button type="button" class="rowbtn aud-pick' + (on ? ' on' : '') + '" data-act="aud-basket" data-id="' + esc(s.memberId) + '" data-name="' + esc(s.name) + '"' + (tag ? ' data-tag="' + tag + '"' : '') + '>' +
        '<span class="box" aria-hidden="true"></span><span><strong>' + esc(s.name) + '</strong>' + (tag ? ' <span class="badge">' + tag + '</span>' : '') +
        '<span class="meta">' + esc([liveDesk() ? s.row && s.row.program : s.program, uiLib.school(s.locationId).name].filter(Boolean).join(' · ')) + '</span></span></button>';
    }).join('');
    var basketList = ui.basket.length ? ui.basket.map(function (b) {
      return '<span class="basket-chip">' + esc(b.name) + (b.tag ? ' <span class="meta">' + esc(b.tag) + '</span>' : '') + '<button type="button" class="basket-x" data-act="aud-basket" data-id="' + esc(b.memberId) + '" data-name="' + esc(b.name) + '" aria-label="Remove ' + esc(b.name) + '">×</button></span>';
    }).join('') : '<p class="quiet">Empty. Pick students below.</p>';
    if (!ui.audChannel) ui.audChannel = 'sms';
    var channel = ui.audChannel === 'sms' ? 'sms' : 'email';
    var isText = channel === 'sms';
    var n = ui.basket.length;
    var channelToggle = '<div class="chips aud-channel" role="group" aria-label="Channel">' +
      '<button type="button" class="chip' + (isText ? ' on' : '') + '" data-act="aud-channel" data-channel="sms">Text (SMS)</button>' +
      '<button type="button" class="chip' + (!isText ? ' on' : '') + '" data-act="aud-channel" data-channel="email">Email</button></div>';

    var emptyRecipients = '<p class="quiet">No recipients yet. ' + (sideNow() === 'goninja' ? 'Search for a child, or add a location, program or age filter.' : 'Search for a student, or add a school, program, rank, or age filter.') + '</p>';
    var recipientChips = n ? '<div class="basket-chips">' + basketList + '</div>' : emptyRecipients;

    var body = wordsFor('msgBody', isText);
    var templates = '<div class="chips compose-templates">' + previewRows('templates').map(function (row) {
      return '<button type="button" class="chip" data-act="compose-template" data-id="' + esc(row.id) + '">' + esc(row.name) + '</button>';
    }).join('') + '</div>';
    var sample = composeSamplePerson();
    var mergeLib = window.CrmMessageMerge;
    var countLine = mergeLib ? mergeLib.smsCountLabel(body, sample) : (body.length + '/480 characters');
    var composer = isText
      ? '<label class="msg-field">Message<textarea id="msg-body" rows="4" maxlength="480" placeholder="Hi {first}, ...">' + esc(body) + '</textarea></label>' + leftOutHtml('msgBody') +
        '<p class="meta" id="msg-count">' + esc(countLine) + '</p>'
      : '<label class="msg-field">Subject<input id="msg-subject" value="' + esc(ui.msgSubject || '') + '" placeholder="Subject line"></label>' +
        '<label class="msg-field">Message<textarea id="msg-body" data-pictures="new-' + (ui.msgDraft || 0) + '" rows="6" placeholder="Hi {first}, ...">' + esc(body) + '</textarea></label>' +
        '<p class="meta">Tap a name tag to drop it in. Each recipient gets their own names.</p>';
    var sendBtn = '<button type="button" class="big primary" data-act="msg-send">Preview ' + (isText ? 'text' : 'email') + ' to ' + n + ' recipient' + (n === 1 ? '' : 's') + '</button>';

    var reviewing = canSendLive(channel) ? currentReview() : null;
    var typedOn = canSendLive(channel) ? composeTyped() : null;
    if (liveDesk()) sendBtn = '';
    if (canSendLive(channel)) {
      sendBtn = reviewing ? window.CrmMessageSend.reviewHtml(esc, reviewing)
        : '<button type="button" class="big primary" data-act="msg-send"' + (ui.msgChecking ? ' disabled' : '') + '>' + (ui.msgChecking ? 'Checking recipients…' : typedOn ? (isText ? 'Review text to this number' : 'Review email to this address') : 'Review ' + (isText ? 'text' : 'email') + ' to ' + n + ' ' + (ui.basket.some(function (b) { return b.tag === 'Lead' || b.tag === 'Trial'; }) ? (n === 1 ? 'person' : 'people') : 'student' + (n === 1 ? '' : 's'))) + '</button>';
    }
    var typedOffer = !typedOn && canSendLive(channel) && typedAllowed() ? '<button type="button" class="big" data-act="msg-typed-on">Send to a number or address</button>' : '';

    var c = (ui.audPreview && ui.audPreview.counts) || (preview && preview.counts) || null;
    var matchedLine = c
      ? '<div class="split aud-matched"><span class="meta">' + (c.matched || 0) + ' student' + ((c.matched || 0) === 1 ? '' : 's') + ' match this filter</span>' +
        ((c.matched || 0) ? '<button type="button" class="textbtn" data-act="aud-add-matched">Add all ' + (c.matched || 0) + ' to recipients</button>' : '') + '</div>'
      : '';
    var schoolChips = [['all', sideNow() === 'goninja' ? 'Both locations' : 'All schools']].concat(previewSchools().filter(function (row) { return inSide(row.id); }).map(function (row) { return [row.id, row.name]; }));
    var ageChips = [['all', 'All ages'], ['4-6', 'Ages 4–6'], ['7-12', 'Ages 7–12'], ['13-99', 'Ages 13+']];
    var ageCurrent = (!ui.audAgeMin && !ui.audAgeMax) ? 'all' : (ui.audAgeMin + '-' + ui.audAgeMax);
    var segment = '<details class="card aud-segment"' + (n ? '' : ' open') + '><summary><span>' + (sideNow() === 'goninja' ? 'Location, program and age' : 'School, program, rank, and age') + '</span></summary><div class="aud-segment-body">' +
      '<p class="meta">School</p>' + composeFilterChips('aud-school', ui.audSchool || 'all', schoolChips) +
      '<p class="meta">Program</p>' + composeFilterChips('aud-program', ui.audProgram, opts.programs) +
      (sideNow() === 'goninja' ? '' : '<p class="meta">Rank</p>' + composeFilterChips('aud-rank', ui.audRank, opts.ranks)) +
      '<p class="meta">Age</p>' + composeFilterChips('aud-age', ageCurrent, ageChips) +
      '<div class="aud-grid compose-selects"><label>Program' + sel('aud-program', ui.audProgram, opts.programs) + '</label>' +
      (sideNow() === 'goninja' ? '' : '<label>Rank' + sel('aud-rank', ui.audRank, opts.ranks) + '</label>') + '</div>' +
      '<div class="aud-grid"><label>Min age<input id="aud-agemin" inputmode="numeric" value="' + esc(ui.audAgeMin) + '" placeholder="5"></label>' +
      '<label>Max age<input id="aud-agemax" inputmode="numeric" value="' + esc(ui.audAgeMax) + '" placeholder="12"></label></div>' +
      (liveDesk() && (ui.audAgeMin || ui.audAgeMax) ? '<p class="compose-warn">Ages are not loaded on this screen yet, so an age filter matches nobody. Search for students by name instead.</p>' : '') +
      '<button type="button" class="big" data-act="aud-resolve">' + (liveDesk() ? 'Count students' : 'Preview count') + '</button>' + matchedLine +
      '</div></details>';

    return '<p class="lede">' + composeLede(isText) + '</p>' +
      channelToggle +
      '<section class="card msg-compose">' + (typedOn ? '<h2>Send to a number or address</h2>' + composeTypedHtml(isText) :
      '<div class="split"><h2>Recipients · ' + n + '</h2>' + (n ? '<button type="button" class="textbtn" data-act="aud-basket-clear">Clear</button>' : '<button type="button" class="textbtn" data-act="aud-basket-clear">Clear</button>') + '</div>' +
      '<label>' + (composeLeads() ? 'Search students, leads and trials' : 'Search students') + '<input id="aud-query" placeholder="' + (composeLeads() ? 'A name, a parent, a phone or an email' : 'Search students or families') + '" value="' + esc(ui.audQuery) + '"></label>' +
      '<div class="stack compose-picks">' + (rosterStatus || pickRows + composePicksNote(students.length)) + '</div>' +
      recipientChips +
      (onlyDestination() ? '<p class="meta msg-only">Only to <strong>' + esc(ui.msgOnly.name + ', ' + window.CrmMemberInfo.address(ui.msgOnly.address)) + '</strong> <button type="button" class="textbtn" data-act="msg-only-clear">Use everyone on file instead</button></p>' : '') +
      typedOffer +
      segment) +
      composer +
      composeToolsHtml('msg-body', true) +
      (reviewing ? '' : composePreviewHtml(isText) + templates) +
      sendBtn +
      '<p class="meta">' + composeDeliveryNote() + '</p></section>';
  }

  function composeLede(isText) {
    var verb = isText ? 'Text' : 'Email';
    if (canSendLive(isText ? 'sms' : 'email')) return verb + ' the students you’ve picked. You see the final list before anything sends.';
    if (liveDesk() && (ui.outboundMode || 'test') !== 'live') {
      return verb + ' the students you’ve picked. Outbound messaging is in test mode, so nothing can be sent yet.';
    }
    if (liveDesk()) return verb + ' the students you’ve picked. Sending ' + (isText ? 'texts' : 'emails') + ' is turned off right now.';
    return verb + ' the students you’ve picked. Preview only — this never ' + (isText ? 'texts' : 'sends') + '.';
  }

  function composeDeliveryNote() {
    if (canSendLive(ui.audChannel === 'email' ? 'email' : 'sms')) return 'Messages are live. They go to each family’s contact on file.';
    if (liveDesk() && (ui.outboundMode || 'test') !== 'live') {
      return 'Nothing is sent. Outbound messaging is in test mode, so this never emails or texts a family.';
    }
    return 'Nothing is sent — delivery is off.';
  }

  function composeSamplePerson() {
    var id = (ui.basket[0] && ui.basket[0].memberId) || '';
    var row = id ? findPerson(id) : null;
    if (!row) {
      // The name of a child of the other side never stands on this one.
      row = deskPeople().filter(function (p) { return p.role !== 'parent' && inSide(memberSchoolId(p)); })[0] || {};
    }
    return {
      id: row.id || id,
      first: row.first || row.firstName || '',
      preferred: row.preferred || row.preferredName || '',
      last: row.last || row.lastName || '',
      familyLast: row.familyLast == null ? (row.last || row.lastName || '') : row.familyLast,
      name: ((row.first || '') + ' ' + (row.last || '')).trim() || (ui.basket[0] && ui.basket[0].name) || (liveDesk() ? '' : 'Sample student'),
    };
  }

  function composePeopleFromBasket() {
    return (ui.basket || []).map(function (b) {
      var row = findPerson(b.memberId) || {};
      return {
        id: b.memberId,
        first: row.first || row.firstName || '',
        preferred: row.preferred || row.preferredName || '',
        last: row.last || row.lastName || '',
        familyLast: row.familyLast == null ? (row.last || row.lastName || '') : row.familyLast,
        name: b.name || ((row.first || '') + ' ' + (row.last || '')).trim() || b.memberId,
      };
    });
  }

  function composeToolsHtml(bodyId, withLinks) {
    if (!window.CrmMessageCompose) return '';
    return window.CrmMessageCompose.chipsHtml({ bodyId: bodyId, links: withLinks !== false });
  }

  function composePreviewHtml(isText) {
    var mergeLib = window.CrmMessageMerge;
    if (!mergeLib) return '';
    var sample = composeSamplePerson();
    var body = mergeLib.renderStaffMessage(ui.msgBody || '', sample);
    var subject = isText ? null : mergeLib.renderStaffMessage(ui.msgSubject || '', sample);
    var missing = mergeLib.missingRecipients((ui.msgSubject || '') + '\n' + (ui.msgBody || ''), composePeopleFromBasket());
    var warn = mergeLib.missingWarning(missing);
    var previewBody = body.ok ? body.text : (ui.msgBody || '');
    var previewSubject = subject && subject.ok ? subject.text : (ui.msgSubject || '');
    return '<div class="compose-preview" id="msg-preview"><strong>' + (liveDesk() ? 'How it reads' + (sample.name ? ' to ' + esc(sample.name) : '') : 'Preview · ' + esc(sample.name || 'sample recipient')) + '</strong>' +
      (isText ? '' : '<p class="meta">Subject: ' + esc(previewSubject || '—') + '</p>') +
      '<p>' + wordsHtml(previewBody || 'Write a message to see how it reads.') + '</p></div>' +
      (warn ? '<p class="compose-warn" id="msg-missing">' + esc(warn) + '</p>' : '');
  }

  function composeLinkState() {
    var mergeLib = window.CrmMessageMerge;
    var events = mergeLib ? mergeLib.upcomingEventLinks(catalogEvents(), store.today, function (id) {
      return uiLib.school(id).name;
    }) : [];
    return {
      open: !!ui.composeLinkOpen,
      query: ui.composeLinkQuery || '',
      school: ui.composeLinkSchool || 'all',
      schools: (data.schools || []).filter(function (row) { return inSide(row.id); }).map(function (row) { return [row.id, row.name]; }),
      events: events,
      plans: mergeLib ? mergeLib.MEMBERSHIP_SIGNUP_LINKS.filter(function (row) { return inSide(row.locationId); }) : [],
      freeClasses: mergeLib && ui.freeClassSchools ? mergeLib.freeClassLinks(ui.freeClassSchools.filter(inView), function (id) { return uiLib.school(id).name; }) : [],
    };
  }

  function composeSheet() {
    if (!ui.composeOpen) return '';
    return '<div class="sheet compose-sheet" data-compose="sheet"><button type="button" class="sheet-back" data-act="compose-close" aria-label="Close compose"></button>' +
      '<div class="panel" role="dialog" aria-modal="true" aria-label="Quick Compose">' +
      '<div class="split compose-sheet-head"><h2>Quick Compose</h2><button type="button" class="sheet-close" data-act="compose-close">' + uiLib.icon('x') + ' Close</button></div>' +
      composeFormHtml('sheet') +
      '</div></div>';
  }

  function audienceView() {
    return composeFormHtml('page');
  }

  /* ---------------------------------------------------------------------- *
   * Reviews — ask members for a Google review, automate milestone asks, and
   * read a reputation roll-up. Backend: GET/PUT /v1/reviews/links,
   * POST /v1/reviews/campaigns, GET/PUT /v1/reviews/milestones,
   * GET /v1/reviews/reputation. REVIEW_REQUESTS_ENABLED + delivery both off ⇒
   * every path is preview: a campaign resolves and shows the count, SENDS
   * NOTHING; links + milestones are preview writes; reputation is read-only.
   * The compose flow reuses the shared audience picker + recipient basket.
   * ---------------------------------------------------------------------- */

  var REVIEW_CHANNELS = [['email', 'Email'], ['sms', 'Text'], ['in_app', 'In-app']];
  var REVIEW_MILESTONES = [
    { key: 'first_checkin', label: 'After first check-in', defaultDelayHours: 24 },
    { key: 'belt_test', label: 'After belt test / promotion', defaultDelayHours: 48 },
  ];

  // Sample per-location Google review links + reputation roll-up. No member data;
  // the links are plausible Google place URLs, the counts are a demo funnel.
  var SAMPLE_REVIEW_LINKS = {
    waunakee: 'https://g.page/r/lvlup-waunakee/review',
    verona: 'https://g.page/r/lvlup-verona/review',
    eastmad: 'https://g.page/r/lvlup-eastmad/review',
    deforest: '',
    goninjaW: 'https://g.page/r/goninja-waunakee/review',
    goninjaV: '',
  };
  var SAMPLE_REPUTATION = {
    waunakee: { asked: 48, sent: 44, clicked: 21, reviewed: 12 },
    verona: { asked: 31, sent: 30, clicked: 14, reviewed: 9 },
    eastmad: { asked: 26, sent: 24, clicked: 10, reviewed: 5 },
    deforest: { asked: 9, sent: 8, clicked: 3, reviewed: 1 },
    goninjaW: { asked: 17, sent: 16, clicked: 7, reviewed: 4 },
    goninjaV: { asked: 0, sent: 0, clicked: 0, reviewed: 0 },
  };

  function reviewSchools() {
    return (data.schools || []).filter(function (s) { return inView(s.id); });
  }

  function reviewLinkValue(id) {
    var draft = ui.reviewLinkDraft[id];
    if (draft != null) return draft;
    return SAMPLE_REVIEW_LINKS[id] || '';
  }

  function reviewMilestoneState(loc, key) {
    var def = REVIEW_MILESTONES.filter(function (m) { return m.key === key; })[0];
    var draft = ui.milestoneDraft[loc + '|' + key] || {};
    return {
      enabled: draft.enabled != null ? draft.enabled : false,
      delayHours: draft.delayHours != null ? draft.delayHours : (def ? def.defaultDelayHours : 24),
      channel: draft.channel || 'in_app',
    };
  }

  function reviewsNav() {
    var items = [['compose', 'Compose'], ['links', 'Review links'], ['milestones', 'Automation'], ['reputation', 'Reputation']];
    return '<div class="chips review-subnav" aria-label="Reviews">' + items.map(function (it) {
      var on = (ui.reviewsTab || 'compose') === it[0];
      return '<button type="button" class="chip' + (on ? ' on' : '') + '" data-act="reviews-tab" data-tab="' + it[0] + '" aria-pressed="' + (on ? 'true' : 'false') + '">' + esc(it[1]) + '</button>';
    }).join('') + '</div>';
  }

  function reviewComposeView() {
    var opts = audOptions();
    var sel = function (id, value, list) {
      return '<select id="' + id + '">' + list.map(function (o) {
        return '<option value="' + esc(o[0]) + '"' + (o[0] === value ? ' selected' : '') + '>' + esc(o[1]) + '</option>';
      }).join('') + '</select>';
    };
    var students = composePickStudents();
    var rosterStatus = liveDesk() ? liveRosterStatusHtml() : '';
    var inBasket = {};
    ui.basket.forEach(function (b) { inBasket[b.memberId] = true; });
    var pickRows = students.map(function (s) {
      var on = inBasket[s.memberId];
      return '<button type="button" class="rowbtn aud-pick' + (on ? ' on' : '') + '" data-act="aud-basket" data-id="' + esc(s.memberId) + '" data-name="' + esc(s.name) + '">' +
        '<span class="box" aria-hidden="true"></span><span><strong>' + esc(s.name) + '</strong>' +
        '<span class="meta">' + esc([liveDesk() ? s.row && s.row.program : s.program, uiLib.school(s.locationId).name].filter(Boolean).join(' · ')) + '</span></span></button>';
    }).join('');
    var basketList = ui.basket.length ? ui.basket.map(function (b) {
      return '<span class="basket-chip">' + esc(b.name) + '<button type="button" class="basket-x" data-act="aud-basket" data-id="' + esc(b.memberId) + '" data-name="' + esc(b.name) + '" aria-label="Remove ' + esc(b.name) + '">×</button></span>';
    }).join('') : '<p class="quiet">Pick members below, or set a segment above and preview the count.</p>';
    var channelChips = REVIEW_CHANNELS.map(function (c) {
      var on = (ui.reviewChannel || 'email') === c[0];
      return '<button type="button" class="chip' + (on ? ' on' : '') + '" data-act="review-channel" data-channel="' + c[0] + '" aria-pressed="' + (on ? 'true' : 'false') + '">' + esc(c[1]) + '</button>';
    }).join('');
    var preview = ui.reviewPreview;
    var previewCard = preview
      ? '<section class="card review-preview"><div class="kpis"><div class="kpi"><span>Resolved</span><strong>' + preview.resolved + '</strong></div>' +
        '<div class="kpi"><span>Would ask</span><strong>' + preview.requested + '</strong></div></div>' +
        '<p class="meta">Channel: ' + esc((REVIEW_CHANNELS.filter(function (c) { return c[0] === preview.channel; })[0] || ['', preview.channel])[1]) +
        ' · each ask links to the member’s own school review page.' + (preview.skipped ? ' ' + preview.skipped + ' skipped (no address / opted out).' : '') + '</p>' +
        '<div class="note">Preview only. <code>REVIEW_REQUESTS_ENABLED=0</code> and delivery are off, so this resolved the recipients and <strong>sent nothing</strong>.</div></section>'
      : '';
    return '<section class="card aud-filters"><h2>Who to ask</h2>' +
      '<div class="aud-grid"><label>Program' + sel('aud-program', ui.audProgram, opts.programs) + '</label>' +
      '<label>Rank' + sel('aud-rank', ui.audRank, opts.ranks) + '</label></div>' +
      '<div class="aud-grid"><label>Min age<input id="aud-agemin" inputmode="numeric" value="' + esc(ui.audAgeMin) + '" placeholder="5"></label>' +
      '<label>Max age<input id="aud-agemax" inputmode="numeric" value="' + esc(ui.audAgeMax) + '" placeholder="12"></label></div></section>' +
      '<section class="aud-basket"><div class="split"><h2>Recipients · ' + ui.basket.length + '</h2>' + (ui.basket.length ? '<button type="button" class="textbtn" data-act="aud-basket-clear">Clear</button>' : '') + '</div>' +
      '<div class="basket-chips">' + basketList + '</div>' +
      '<label>Search members<input id="aud-query" placeholder="' + (liveDesk() ? 'Search members' : 'Search sample members') + '" value="' + esc(ui.audQuery) + '"></label>' +
      '<div class="stack">' + (rosterStatus || pickRows + composePicksNote(students.length)) + '</div></section>' +
      '<section class="card review-compose"><h2>The ask</h2>' +
      '<div class="review-channels"><span class="meta">Channel</span><div class="chips">' + channelChips + '</div></div>' +
      '<label>Message<textarea id="review-message" rows="3" placeholder="Hi {{first}}, would you leave us a quick Google review? {{link}}">' + esc(ui.reviewMessage) + '</textarea></label>' +
      composeToolsHtml('review-message', true) +
      '<p class="meta">Leave blank for the default ask. <code>{{link}}</code> becomes the member’s own school review link.</p>' +
      '<button type="button" class="big primary" data-act="review-resolve">Preview recipients</button></section>' +
      previewCard;
  }

  function reviewLinksView() {
    var rows = reviewSchools().map(function (s) {
      var val = reviewLinkValue(s.id);
      return '<div class="review-link-row"><div class="review-link-who"><strong>' + esc(s.name) + '</strong>' +
        (val ? '<a class="meta review-link-a" href="' + esc(val) + '" target="_blank" rel="noopener">Open page ↗</a>' : '<span class="meta">No link yet</span>') + '</div>' +
        '<input class="review-link-input" data-id="' + esc(s.id) + '" value="' + esc(val) + '" placeholder="https://g.page/r/…/review">' +
        '<button type="button" class="ghost" data-act="review-link-save" data-id="' + esc(s.id) + '">Save</button></div>';
    }).join('');
    return '<section class="card"><h2>Google review links</h2>' +
      '<p class="meta">One public Google review URL per school. Each ask uses the member’s own school link.</p>' +
      '<div class="review-link-list">' + rows + '</div>' +
      '<div class="note">Saving a link stays in this practice studio. It is not published.</div></section>';
  }

  function reviewMilestonesView() {
    var schools = reviewSchools();
    var grid = schools.map(function (s) {
      var cells = REVIEW_MILESTONES.map(function (m) {
        var st = reviewMilestoneState(s.id, m.key);
        var key = s.id + '|' + m.key;
        var chanSel = '<select class="milestone-channel" data-key="' + esc(key) + '">' + REVIEW_CHANNELS.map(function (c) {
          return '<option value="' + c[0] + '"' + (st.channel === c[0] ? ' selected' : '') + '>' + esc(c[1]) + '</option>';
        }).join('') + '</select>';
        return '<div class="milestone-cell' + (st.enabled ? ' on' : '') + '">' +
          '<div class="split"><strong>' + esc(m.label) + '</strong>' +
          '<button type="button" class="pill-toggle' + (st.enabled ? ' on' : '') + '" role="switch" aria-checked="' + (st.enabled ? 'true' : 'false') + '" data-act="milestone-toggle" data-key="' + esc(key) + '"><span class="pill-knob"></span></button></div>' +
          '<div class="milestone-fields"><label>Delay (hrs)<input class="milestone-delay" inputmode="numeric" data-key="' + esc(key) + '" value="' + st.delayHours + '"></label>' +
          '<label>Channel' + chanSel + '</label></div></div>';
      }).join('');
      return '<div class="milestone-school"><h3>' + esc(s.name) + '</h3><div class="milestone-row">' + cells + '</div></div>';
    }).join('');
    return '<section class="card"><h2>Milestone auto-asks</h2>' +
      '<p class="meta">Automatically ask for a review a set time after a member’s first check-in or belt test. Per school.</p>' +
      '<div class="milestone-grid">' + grid + '</div>' +
      '<div class="note">Automation ships dark (<code>REVIEW_REQUESTS_ENABLED=0</code>): every milestone is off and nothing fires. Toggles here are a preview.</div></section>';
  }

  function reviewReputationView() {
    var schools = reviewSchools();
    var totals = { asked: 0, sent: 0, clicked: 0, reviewed: 0 };
    var rows = schools.map(function (s) {
      var r = SAMPLE_REPUTATION[s.id] || { asked: 0, sent: 0, clicked: 0, reviewed: 0 };
      totals.asked += r.asked; totals.sent += r.sent; totals.clicked += r.clicked; totals.reviewed += r.reviewed;
      var rate = r.asked ? Math.round((r.reviewed / r.asked) * 100) : 0;
      return '<div class="rep-row" role="row"><span data-label="School"><strong>' + esc(s.name) + '</strong></span>' +
        '<span class="tabular" data-label="Asked">' + r.asked + '</span>' +
        '<span class="tabular" data-label="Sent">' + r.sent + '</span>' +
        '<span class="tabular" data-label="Clicked">' + r.clicked + '</span>' +
        '<span class="tabular" data-label="Reviewed">' + r.reviewed + '</span>' +
        '<span class="tabular" data-label="Rate">' + rate + '%</span></div>';
    }).join('');
    var totalRate = totals.asked ? Math.round((totals.reviewed / totals.asked) * 100) : 0;
    return '<section class="card"><h2>Reputation</h2>' +
      '<p class="meta">Review-ask funnel across campaigns and milestone auto-asks. Sample roll-up.</p>' +
      '<div class="kpis rep-kpis"><div class="kpi"><span>Asked</span><strong>' + totals.asked + '</strong></div>' +
      '<div class="kpi"><span>Sent</span><strong>' + totals.sent + '</strong></div>' +
      '<div class="kpi"><span>Clicked</span><strong>' + totals.clicked + '</strong></div>' +
      '<div class="kpi"><span>Reviewed</span><strong>' + totals.reviewed + '</strong></div></div>' +
      '<div class="rep-table" role="table" aria-label="Reputation by school">' +
      '<div class="rep-row rep-head" role="row"><span role="columnheader">School</span><span role="columnheader">Asked</span><span role="columnheader">Sent</span><span role="columnheader">Clicked</span><span role="columnheader">Reviewed</span><span role="columnheader">Rate</span></div>' +
      rows +
      '<div class="rep-row rep-total" role="row"><span data-label="School">All schools</span>' +
      '<span class="tabular" data-label="Asked">' + totals.asked + '</span>' +
      '<span class="tabular" data-label="Sent">' + totals.sent + '</span>' +
      '<span class="tabular" data-label="Clicked">' + totals.clicked + '</span>' +
      '<span class="tabular" data-label="Reviewed">' + totals.reviewed + '</span>' +
      '<span class="tabular" data-label="Rate">' + totalRate + '%</span></div></div></section>';
  }

  function reviewsView() {
    if (liveDesk()) {
      return hqBackNav('reviews') + '<h1>Reviews</h1><section class="card"><div class="split"><h2>Automatic review requests</h2><span class="badge">Not sending yet</span></div>' +
        '<p>Nothing asks families for a review on its own yet. To ask now, send a message with your school’s Google review link.</p>' +
        '<button type="button" class="big primary" data-act="people-view" data-view="audience">Open Messages</button></section>';
    }
    var tab = ui.reviewsTab || 'compose';
    var body = tab === 'links' ? reviewLinksView()
      : tab === 'milestones' ? reviewMilestonesView()
      : tab === 'reputation' ? reviewReputationView()
      : reviewComposeView();
    return hqBackNav('reviews') +
      '<h1>Reviews</h1><p class="lede">Ask members for a Google review, automate milestone asks, and watch your reputation. Preview only — this never sends.</p>' +
      reviewsNav() + body;
  }

  function resolveReviewPreview() {
    ui.audProgram = (document.getElementById('aud-program') || {}).value || ui.audProgram;
    ui.audRank = (document.getElementById('aud-rank') || {}).value || ui.audRank;
    ui.audAgeMin = (document.getElementById('aud-agemin') || {}).value || '';
    ui.audAgeMax = (document.getElementById('aud-agemax') || {}).value || '';
    var box = document.getElementById('review-message');
    if (box) ui.reviewMessage = box.value;
    var resolved = audResolveSample();
    var count = (resolved.counts && resolved.counts.members) || 0;
    // A small, deterministic "skipped" share stands in for no-address / opted-out.
    var skipped = Math.floor(count * 0.08);
    ui.reviewPreview = {
      channel: ui.reviewChannel || 'email',
      resolved: count,
      requested: Math.max(0, count - skipped),
      skipped: skipped,
    };
    render();
  }

  function hqBackNav(active) {
    var items = [['members', 'Members'], ['pipeline', 'Pipeline'], ['ads', 'Ads'], ['social', 'Social'], ['audience', 'Messages'], ['reviews', 'Reviews']];
    if (canOpenSettings()) items.push(['settings', 'Settings']);
    items = items.filter(function (it) { return pageReady('people', it[0]); });
    return '<div class="chips hq-subnav" aria-label="HQ surfaces">' + items.map(function (it) {
      var on = it[0] === active;
      return '<button type="button" class="chip' + (on ? ' on' : '') + '" data-act="people-view" data-view="' + it[0] + '" aria-pressed="' + (on ? 'true' : 'false') + '">' + esc(it[1]) + '</button>';
    }).join('') + '</div>';
  }

  /* ---- Admin / Settings console (admin-only) ---- */

  var DASH_ROLE_LABEL = { admin: 'Admin', lead: 'School Lead', ops: 'Ops', frontdesk: 'Front Desk' };

  function adminSample() {
    var schoolName = function (id) { return uiLib.school(id).name; };
    return {
      sample: true,
      staff: [
        { staffId: 'adm-1', email: 'owner@lvlup.example', name: 'Morgan Sample', firebaseRole: 'admin', dashRole: 'admin', preset: 'owner', canFinance: true, active: true, homeSchool: null, schools: [], access: { revenue: true, billing: true, payroll: true, reports: true, pos: true, events: true, messaging: true, settings: true } },
        { staffId: 'adm-2', email: 'manager.waunakee@lvlup.example', name: 'Avery Sample', firebaseRole: 'staff', dashRole: 'lead', preset: 'manager', canFinance: true, active: true, homeSchool: 'waunakee', schools: ['waunakee'], access: { revenue: true, billing: true, payroll: true, reports: true, pos: true, events: true, messaging: true, settings: false } },
        { staffId: 'adm-3', email: 'instructor.east@lvlup.example', name: 'Quinn Sample', firebaseRole: 'staff', dashRole: 'ops', preset: 'instructor', canFinance: false, active: true, homeSchool: 'eastmad', schools: ['eastmad'], access: { revenue: false, billing: false, payroll: false, reports: false, pos: false, events: false, messaging: false, settings: false } },
        { staffId: 'adm-4', email: 'desk.verona@lvlup.example', name: 'Riley Sample', firebaseRole: 'staff', dashRole: 'frontdesk', preset: 'front_desk', canFinance: false, active: true, homeSchool: 'verona', schools: ['verona'], access: { revenue: false, billing: true, payroll: false, reports: false, pos: true, events: true, messaging: true, settings: false } },
        { staffId: 'adm-5', email: 'former.desk@lvlup.example', name: 'Jamie Sample', firebaseRole: 'staff', dashRole: 'frontdesk', preset: 'front_desk', canFinance: false, active: false, homeSchool: 'deforest', schools: ['deforest'], access: { revenue: false, billing: true, payroll: false, reports: false, pos: true, events: true, messaging: true, settings: false } },
      ],
      locations: (data.schools || []).map(function (s) {
        return { locationId: s.id, name: s.name, brand: s.partyBrand || (String(s.id).indexOf('goninja') === 0 ? 'goninja' : 'lvlup'), active: true };
      }),
      programs: {
        programs: [
          { code: 'taekwondo', label: 'Taekwondo', tierable: true },
          { code: 'mini_tigers', label: 'Mini Tigers', tierable: false },
          { code: 'tigers', label: 'Tigers', tierable: true },
          { code: 'leadership', label: 'ADP', tierable: true },
          { code: 'goninja', label: 'Go Ninja', tierable: false },
        ],
        tiers: [{ code: 'adp', label: 'ADP' }, { code: 'legacy', label: 'Legacy' }, { code: 'tiger_leaders', label: 'Tiger Leaders' }],
        teams: [{ code: 'competition', label: 'Competition' }, { code: 'demo', label: 'Demo' }, { code: 'fight', label: 'Fight' }],
        managedVia: 'plan-catalog',
      },
      taxRates: {
        rates: ['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV'].map(function (id) {
          if (id === 'waunakee') return { locationId: id, rateBps: 550, ratePercent: 5.5, jurisdiction: 'WI 5% + Dane County 0.5%', effectiveOn: '2026-01-01', active: true, configured: true };
          return { locationId: id, rateBps: 0, ratePercent: 0, jurisdiction: null, effectiveOn: null, active: false, configured: false };
        }),
        taxableCategories: [
          { category: 'membership', label: 'Membership / tuition', taxable: false },
          { category: 'private-lesson', label: 'Private lessons', taxable: false },
          { category: 'proshop', label: 'Pro shop / retail', taxable: true },
          { category: 'uniform', label: 'Uniforms & gis', taxable: true },
          { category: 'gear', label: 'Gear & equipment', taxable: true },
          { category: 'merch', label: 'Merchandise', taxable: true },
          { category: 'party', label: 'Birthday parties', taxable: false },
          { category: 'camp', label: 'Camps & clinics', taxable: false },
          { category: 'dropin', label: 'Drop-ins / open gym', taxable: false },
          { category: 'belt-test', label: 'Belt testing', taxable: false },
        ],
      },
      _schoolName: schoolName,
    };
  }

  function pullAdmin() {
    if (uiLib.dataMode() !== 'live' || !uiLib.token() || !isAdminStaff()) { ui.adminLive = null; return; }
    Promise.all([
      uiLib.api('/v1/admin/staff'),
      uiLib.api('/v1/admin/locations'),
      uiLib.api('/v1/admin/programs'),
      uiLib.api('/v1/admin/tax-rates'),
    ]).then(function (res) {
      var staffRes = res[0], locRes = res[1], progRes = res[2], taxRes = res[3];
      if (staffRes.ok && staffRes.body && staffRes.body.staff) {
        ui.adminLive = {
          sample: false,
          staff: staffRes.body.staff,
          locations: (locRes.ok && locRes.body && locRes.body.locations) || [],
          programs: (progRes.ok && progRes.body) || null,
          taxRates: (taxRes.ok && taxRes.body) || null,
        };
        render();
      } else {
        ui.adminLive = null;
      }
    });
  }

  function adminData() {
    if (ui.adminLive && uiLib.dataMode() === 'live') return ui.adminLive;
    return adminSample();
  }

  function adminSchoolName(id) {
    if (!id) return '—';
    try { return uiLib.school(id).name; } catch (err) { return id; }
  }

  // The write flag ships off; the console is read-only until an admin enables it.
  function adminGatedNote() {
    return '<p class="note admin-gated" role="note">Editing is off in this preview (<code>ADMIN_SETTINGS_WRITE_ENABLED=0</code>). Reads are live for admins; add / edit / deactivate are shown but disabled until the owner turns writes on. Nothing here charges.</p>';
  }

  var ACCESS_PRESETS = {
    owner: { label: 'Owner', access: { revenue: true, billing: true, payroll: true, reports: true, pos: true, events: true, messaging: true, settings: true } },
    manager: { label: 'Manager', access: { revenue: true, billing: true, payroll: true, reports: true, pos: true, events: true, messaging: true, settings: false } },
    instructor: { label: 'Instructor', access: { revenue: false, billing: false, payroll: false, reports: false, pos: false, events: false, messaging: false, settings: false } },
    front_desk: { label: 'Front desk', access: { revenue: false, billing: true, payroll: false, reports: false, pos: true, events: true, messaging: true, settings: false } },
  };
  var ACCESS_FIELDS = [
    ['revenue', 'Revenue and financials', 'Today’s revenue and the finance pages.'],
    ['billing', 'Payments and billing', 'Take payments and see billing. Refunds need a manager or the owner.'],
    ['payroll', 'Payroll and time clock admin', 'Timesheets, rates, and the payroll export.'],
    ['reports', 'Reports', 'School reports beyond the front desk.'],
    ['pos', 'Pro shop and POS', 'The register and shop stock.'],
    ['events', 'Events editing', 'Create and edit events. Viewing stays open.'],
    ['messaging', 'Messaging and automations', 'Send messages and edit automations.'],
    ['settings', 'Settings and admin', 'This screen and school settings.'],
  ];
  var ACCESS_SCHOOLS = ['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV'];

  function copyAccess(access) {
    var out = {};
    ACCESS_FIELDS.forEach(function (field) { out[field[0]] = !!(access && access[field[0]]); });
    return out;
  }

  function staffDirectory() {
    var source = adminData();
    var key = source.sample ? 'sample' : 'live';
    if (!ui.staffLocal || ui.staffLocalSource !== key) {
      ui.staffLocal = (source.staff || []).map(function (row) {
        var copy = JSON.parse(JSON.stringify(row));
        if (!copy.access) copy.access = copyAccess((ACCESS_PRESETS[copy.preset] || ACCESS_PRESETS.front_desk).access);
        if (!copy.preset) copy.preset = 'front_desk';
        return copy;
      });
      ui.staffLocalSource = key;
      if (!ui.staffFocus) ui.staffFocus = (ui.staffLocal[0] && ui.staffLocal[0].staffId) || 'new';
    }
    return ui.staffLocal;
  }

  function staffDraft() {
    if (ui.staffDraft && ui.staffDraftId === ui.staffFocus) return ui.staffDraft;
    if (ui.staffFocus === 'new') {
      ui.staffDraft = { staffId: '', email: '', name: '', preset: 'front_desk', access: copyAccess(ACCESS_PRESETS.front_desk.access), schools: [], homeSchool: '', active: true };
    } else {
      var found = staffDirectory().filter(function (row) { return row.staffId === ui.staffFocus; })[0];
      ui.staffDraft = found ? JSON.parse(JSON.stringify(found)) : { staffId: '', email: '', name: '', preset: 'front_desk', access: copyAccess(ACCESS_PRESETS.front_desk.access), schools: [], homeSchool: '', active: true };
      if (!ui.staffDraft.access) ui.staffDraft.access = copyAccess(ACCESS_PRESETS.front_desk.access);
    }
    ui.staffDraftId = ui.staffFocus;
    return ui.staffDraft;
  }

  function saveStaffAccess(toggleActive) {
    var draft = staffDraft();
    var nameEl = document.getElementById('staff-name');
    var emailEl = document.getElementById('staff-email');
    if (nameEl) draft.name = nameEl.value.trim();
    if (emailEl) draft.email = emailEl.value.trim().toLowerCase();
    if (toggleActive) draft.active = draft.active === false;
    if (!draft.email || draft.email.indexOf('@') < 1 || draft.email.indexOf('.') < 0) {
      toast('bad', 'Enter a valid email.');
      return;
    }
    draft.canFinance = !!(draft.access && draft.access.revenue);
    var isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(draft.staffId || '');
    if (uiLib.dataMode() === 'live' && uiLib.token()) {
      var body = {
        email: draft.email, name: draft.name, preset: draft.preset, access: draft.access,
        schools: draft.schools || [], homeSchool: draft.homeSchool || null,
        canFinance: draft.canFinance, active: draft.active !== false,
      };
      uiLib.api(isUuid ? '/v1/admin/staff/' + draft.staffId : '/v1/admin/staff', {
        method: isUuid ? 'PATCH' : 'POST', body: body,
      }).then(function (res) {
        if (res.status === 503) toast('ok', 'Staff access editing is off until the owner turns writes on. Nothing was saved.');
        else if (res.ok && res.body && res.body.staff) {
          toast('ok', 'Staff access saved. They may need to sign in again. Nothing was charged.');
          ui.staffLocalSource = '';
          pullAdmin();
        } else toast('bad', (res.body && res.body.error && res.body.error.message) || 'Could not save staff access.');
        render();
      });
      return;
    }
    var list = staffDirectory();
    var next = JSON.parse(JSON.stringify(draft));
    if (!next.staffId) {
      next.staffId = 'sample-' + String(Date.now());
      list.unshift(next);
    } else {
      var idx = -1;
      list.forEach(function (row, i) { if (row.staffId === next.staffId) idx = i; });
      if (idx >= 0) list[idx] = next;
      else list.unshift(next);
    }
    ui.staffFocus = next.staffId;
    ui.staffDraftId = '';
    toast('ok', 'Saved in this preview. Database writes stay off until the owner turns them on. Nothing was charged.');
    render();
  }

  function adminStaffEditor(draft) {
    var preset = ACCESS_PRESETS[draft.preset] ? draft.preset : 'front_desk';
    var presetOpts = Object.keys(ACCESS_PRESETS).map(function (id) {
      return '<option value="' + id + '"' + (id === preset ? ' selected' : '') + '>' + esc(ACCESS_PRESETS[id].label) + '</option>';
    }).join('');
    var switches = ACCESS_FIELDS.map(function (field) {
      var on = !!(draft.access && draft.access[field[0]]);
      return '<label class="access-switch"><input type="checkbox" data-act="staff-toggle" data-key="' + field[0] + '"' + (on ? ' checked' : '') + '>' +
        '<span><strong>' + esc(field[1]) + '</strong><small>' + esc(field[2]) + '</small></span></label>';
    }).join('');
    var schools = ACCESS_SCHOOLS.map(function (id) {
      var on = draft.schools && draft.schools.indexOf(id) >= 0;
      return '<label class="chip"><input type="checkbox" data-act="staff-school" data-id="' + esc(id) + '"' + (on ? ' checked' : '') + '> ' + esc(adminSchoolName(id)) + '</label>';
    }).join('');
    var homeOpts = '<option value="">No single home</option>' + ACCESS_SCHOOLS.map(function (id) {
      return '<option value="' + esc(id) + '"' + (draft.homeSchool === id ? ' selected' : '') + '>' + esc(adminSchoolName(id)) + '</option>';
    }).join('');
    return '<form class="card admin-staff-editor" id="staff-access-editor">' +
      '<h3>' + (draft.staffId ? 'Edit access' : 'Add a person') + '</h3>' +
      '<div class="admin-tax-grid">' +
      '<label>Name<input id="staff-name" data-act="staff-field" data-key="name" value="' + esc(draft.name || '') + '" autocomplete="off"></label>' +
      '<label>Email<input id="staff-email" data-act="staff-field" data-key="email" type="email" value="' + esc(draft.email || '') + '" autocomplete="off" placeholder="name@example.com"></label>' +
      '</div>' +
      '<label>Preset<select id="staff-preset" data-act="staff-preset">' + presetOpts + '</select></label>' +
      '<p class="meta">A preset fills the switches. Each switch stays editable for this person. Front desk starts as the full desk.</p>' +
      '<div class="access-grid">' + switches + '</div>' +
      '<div class="admin-field"><span class="admin-label">Schools they can see</span><div class="school-picks">' + schools + '</div></div>' +
      '<p class="meta">An owner with no school checked, or every school checked, can see every school. Checking only some limits them to those schools.</p>' +
      '<label>Home school<select id="staff-home" data-act="staff-home">' + homeOpts + '</select></label>' +
      '<div class="pipe-actions"><button type="button" class="big primary" data-act="staff-save">Save access</button>' +
      (draft.staffId ? '<button type="button" class="big" data-act="staff-active">' + (draft.active === false ? 'Reactivate' : 'Deactivate') + '</button>' : '') +
      '</div></form>';
  }

  function adminStaffCard(row) {
    var label = (ACCESS_PRESETS[row.preset] && ACCESS_PRESETS[row.preset].label) || DASH_ROLE_LABEL[row.dashRole] || row.preset || 'Staff';
    var on = ui.staffFocus === row.staffId;
    var schools = (row.schools && row.schools.length)
      ? row.schools.map(function (id) { return esc(adminSchoolName(id)); }).join(', ')
      : (row.preset === 'owner' ? 'All schools' : 'No school yet');
    return '<button type="button" class="card admin-staff' + (row.active ? '' : ' is-off') + (on ? ' on' : '') + '" data-act="staff-pick" data-id="' + esc(row.staffId) + '">' +
      '<div class="split"><strong>' + esc(row.name || row.email) + '</strong><span class="role-pill">' + esc(label) + '</span></div>' +
      '<span class="meta">' + esc(row.email) + '</span>' +
      '<span class="meta">' + schools + (row.active ? '' : ' · Inactive') + '</span></button>';
  }

  function adminStaffTab() {
    var rows = staffDirectory();
    if (!ui.staffFocus) ui.staffFocus = (rows[0] && rows[0].staffId) || 'new';
    var list = rows.map(adminStaffCard).join('') || '<p class="quiet">No staff logins.</p>';
    return '<section class="admin-section" id="staff-access">' +
      '<div class="split"><h2>Staff access</h2>' +
      '<button type="button" class="big primary" data-act="staff-add">＋ Add staff</button></div>' +
      '<p class="lede">The only place to add or edit a staff login. Switches are per person. Presets only fill them in. Nothing here charges.</p>' +
      adminStaffEditor(staffDraft()) +
      '<div class="stack admin-staff-list">' + list + '</div></section>';
  }

  function adminLocationsTab(d) {
    var rows = (d.locations || []).map(function (loc) {
      var brandLabel = loc.brand === 'goninja' ? 'Go Ninja' : 'LVLUP';
      return '<article class="card admin-loc' + (loc.active ? '' : ' is-off') + '">' +
        '<div class="split"><div><strong>' + esc(loc.name) + '</strong>' +
        '<span class="meta">' + esc(loc.locationId) + ' · ' + esc(brandLabel) + '</span></div>' +
        '<span class="badge ' + (loc.brand === 'goninja' ? 'goninja' : 'lvlup') + '">' + esc(brandLabel) + '</span></div>' +
        '<div class="pipe-actions"><button type="button" class="big" disabled title="Enable writes to rename">Rename</button>' +
        '<button type="button" class="big" disabled title="Enable writes to toggle">' + (loc.active ? 'Set inactive' : 'Set active') + '</button></div>' +
        '</article>';
    }).join('');
    return '<section class="admin-section">' +
      '<h2>Locations</h2><p class="lede">The canonical six. The display name and active flag are editable — the id is fixed, so a non-canonical school can never be invented.</p>' +
      '<div class="stack admin-loc-list">' + rows + '</div></section>';
  }

  // GymDesk-parity membership configuration. The two owner panels — "Access To
  // Training" and "Pricing" — rendered for a sample plan. Preview/read-only while
  // the plan-catalog write flag is off (PLAN_CATALOG_WRITE_ENABLED); the backend
  // (plan-catalog.ts, migration 085) persists every field shown here. Never charges.
  var MC_ACCESS_PROGRAMS = [
    ['ata_instructor_certification', 'ATA Instructor Certification'],
    ['athlete_development', 'Athlete Development Program'],
    ['competition_team', 'Competition Team'],
    ['events_camps', 'Events and Camps'],
    ['fitboxing', 'Fitboxing'],
    ['lvlup_legacy', 'LVLUP Legacy'],
    ['mini_tigers', 'Mini Tigers'],
    ['taekwondo', 'Taekwondo'],
    ['tiger_leadership', 'Tiger Leadership Team'],
    ['tigers', 'Tigers'],
  ];

  // A representative LVLUP membership, matching GymDesk's two config panels.
  function mcSamplePlan() {
    return {
      name: 'Taekwondo — Standard (2×/week)',
      amountCents: 16900,
      // Panel 1 — Access To Training
      sessionsPerPeriod: 2,
      attendancePeriod: 'week',
      membershipCapacity: null, // Unlimited
      sessionRollover: false,
      access: {
        taekwondo: true,
        competition_team: false,
        events_camps: true,
        tiger_leadership: false,
      },
      // Panel 2 — Pricing
      pricingType: 'recurring',
      billingInterval: 1,
      billingPeriod: 'month',
      maxPayments: null, // No Limit
      startOnFirstCheckin: true,
      signupFeeCents: 5000,
      lateFeeCents: 2500,
      lateFeeDays: 10,
      family: {
        2: { kind: 'percent', percentOff: 10 },
        3: { kind: 'percent', percentOff: 20 },
        4: { kind: 'amount', amountOffCents: 5000 },
      },
    };
  }

  function mcMoney(cents) {
    return uiLib.money(Number(cents) || 0);
  }

  // A small segmented control rendered read-only (one option marked on).
  function mcSegment(label, options, current) {
    var btns = options.map(function (opt) {
      var on = opt[0] === current;
      return '<button type="button" class="' + (on ? 'on' : '') + '" aria-selected="' + (on ? 'true' : 'false') + '" disabled>' + esc(opt[1]) + '</button>';
    }).join('');
    return '<div class="mc-field"><span class="admin-label">' + esc(label) + '</span>' +
      '<div class="segment" role="tablist">' + btns + '</div></div>';
  }

  function mcToggle(label, note, on) {
    return '<label class="portal-toggle"><input type="checkbox"' + (on ? ' checked' : '') + ' disabled>' +
      '<span><strong>' + esc(label) + '</strong>' + (note ? '<small>' + esc(note) + '</small>' : '') + '</span></label>';
  }

  // Panel 1 — Access To Training.
  function mcAccessPanel(plan) {
    var period = plan.attendancePeriod || 'week';
    var attendance = '<div class="admin-tax-grid">' +
      '<label>How many times can a member attend?<input type="number" inputmode="numeric" value="' + (plan.sessionsPerPeriod == null ? '' : esc(String(plan.sessionsPerPeriod))) + '" placeholder="Unlimited" disabled></label>' +
      '<label>Per<select disabled><option' + (period === 'week' ? ' selected' : '') + '>Week</option><option' + (period === 'month' ? ' selected' : '') + '>Month</option></select></label>' +
      '</div>' +
      '<p class="meta">' + (plan.sessionsPerPeriod == null ? 'Unlimited attendance — no session count set.' : esc(plan.sessionsPerPeriod + ' session' + (plan.sessionsPerPeriod === 1 ? '' : 's') + ' per ' + period + '.')) + '</p>';

    var capacity = '<div class="admin-tax-grid">' +
      '<label class="admin-tax-active"><input type="checkbox"' + (plan.membershipCapacity == null ? ' checked' : '') + ' disabled> Unlimited</label>' +
      '<label>Capacity<input type="number" inputmode="numeric" value="' + (plan.membershipCapacity == null ? '' : esc(String(plan.membershipCapacity))) + '" placeholder="Unlimited" disabled></label>' +
      '</div>';

    var accessRows = MC_ACCESS_PROGRAMS.map(function (p) {
      var granted = !!(plan.access && plan.access[p[0]]);
      var allSessions = granted && plan.access[p[0]] === true;
      return '<div class="admin-field prog-row mc-access-row">' +
        '<label class="mc-check"><input type="checkbox"' + (granted ? ' checked' : '') + ' disabled> <span>' + esc(p[1]) + '</span></label>' +
        '<label class="mc-allsessions"><input type="checkbox"' + (allSessions ? ' checked' : '') + ' disabled> <span class="meta">All sessions</span></label>' +
        '</div>';
    }).join('');

    return '<section class="card mc-panel">' +
      '<h3>Access To Training</h3>' +
      '<div class="mc-group"><strong class="mc-h">Attendance</strong>' + attendance + '</div>' +
      '<div class="mc-group"><strong class="mc-h">Membership capacity</strong>' + capacity + '</div>' +
      '<div class="mc-group">' + mcToggle('Session roll over', 'Unused sessions carry into the next period.', plan.sessionRollover) + '</div>' +
      '<div class="mc-group"><strong class="mc-h">Programs</strong>' +
      '<p class="meta">The programs this membership grants, each with an all-sessions toggle (vs specific rosters).</p>' +
      '<div class="stack mc-access-list">' + accessRows + '</div></div>' +
      '</section>';
  }

  // Panel 2 — Pricing.
  function mcFamilyRow(ordinalLabel, spec) {
    var isPct = !spec || spec.kind !== 'amount';
    var val = spec ? (isPct ? (spec.percentOff + '%') : mcMoney(spec.amountOffCents)) : '—';
    return '<div class="admin-field prog-row"><span>' + esc(ordinalLabel) + ' family member</span>' +
      '<span class="badge' + (spec ? '' : ' off') + '">' + esc(spec ? (val + ' off') : 'No discount') + '</span></div>';
  }

  function mcPricingPanel(plan) {
    var typeTabs = mcSegment('Type', [
      ['recurring', 'Recurring'], ['one_time', 'One-time'], ['per_session', 'Per-session'], ['trial', 'Trial'],
    ], plan.pricingType);

    var price = '<div class="admin-tax-grid">' +
      '<label>Price<input type="text" inputmode="decimal" value="' + esc(mcMoney(plan.amountCents)) + '" disabled></label>' +
      '<label>Every<input type="number" inputmode="numeric" value="' + (plan.billingInterval == null ? '' : esc(String(plan.billingInterval))) + '" disabled></label>' +
      '</div>' +
      '<div class="admin-tax-grid">' +
      '<label>Period<select disabled><option' + (plan.billingPeriod === 'week' ? ' selected' : '') + '>Week(s)</option><option' + (plan.billingPeriod !== 'week' ? ' selected' : '') + '>Month(s)</option></select></label>' +
      '<label>Max number of payments<input type="text" value="' + (plan.maxPayments == null ? 'No Limit' : esc(String(plan.maxPayments))) + '" disabled></label>' +
      '</div>';

    var fees = '<div class="admin-tax-grid">' +
      '<label>Sign-up fee<input type="text" inputmode="decimal" value="' + esc(mcMoney(plan.signupFeeCents)) + '" disabled></label>' +
      '<label>Late fee<input type="text" inputmode="decimal" value="' + esc(mcMoney(plan.lateFeeCents)) + '" disabled></label>' +
      '</div>' +
      '<p class="meta">' + (Number(plan.lateFeeCents) > 0 ? esc('Charged when a payment is ' + plan.lateFeeDays + ' day' + (plan.lateFeeDays === 1 ? '' : 's') + ' overdue.') : 'No late fee.') + '</p>';

    var family = '<div class="stack">' +
      mcFamilyRow('2nd', plan.family && plan.family[2]) +
      mcFamilyRow('3rd', plan.family && plan.family[3]) +
      mcFamilyRow('4th+', plan.family && plan.family[4]) +
      '</div>' +
      '<p class="meta">Applied when other paying members share the family account.</p>';

    return '<section class="card mc-panel">' +
      '<h3>Pricing</h3>' +
      '<div class="mc-group">' + typeTabs + '</div>' +
      '<div class="mc-group"><strong class="mc-h">Price</strong>' + price + '</div>' +
      '<div class="mc-group">' + mcToggle('Start membership on first check-in', 'Billing anchors to the first attendance.', plan.startOnFirstCheckin) + '</div>' +
      '<div class="mc-group"><strong class="mc-h">Fees</strong>' + fees + '</div>' +
      '<div class="mc-group"><strong class="mc-h">Family discounts</strong>' + family + '</div>' +
      '</section>';
  }

  function membershipConfigHtml() {
    var plan = mcSamplePlan();
    return '<section class="admin-section mc-config">' +
      '<div class="split"><h2>Membership configuration</h2>' +
      '<button type="button" class="big primary" disabled title="Enable plan-catalog writes to save">Save membership</button></div>' +
      '<p class="lede">GymDesk-parity configuration for a membership plan — <strong>Access To Training</strong> and <strong>Pricing</strong>. Preview below: editing is off (<code>PLAN_CATALOG_WRITE_ENABLED=0</code>) and nothing here charges. The backend persists every field (plan-catalog · <code>/v1/plan-catalog/plans</code>).</p>' +
      '<div class="card mc-sample-head"><strong>' + esc(plan.name) + '</strong><span class="meta">' + esc(mcMoney(plan.amountCents)) + ' / month · Waunakee · sample</span></div>' +
      '<div class="mc-panels">' + mcAccessPanel(plan) + mcPricingPanel(plan) + '</div>' +
      '</section>';
  }

  function adminProgramsTab(d) {
    var p = d.programs || {};
    var tierNote = function (t) { return t ? ' <span class="chip">Tierable</span>' : ''; };
    var progRows = (p.programs || []).map(function (row) {
      var counts = (typeof row.activePlans === 'number') ? '<span class="meta">' + row.activePlans + ' active · ' + (row.totalPlans || 0) + ' total plans</span>' : '';
      var expansion = row.code === 'leadership' ? ' <span class="meta">Athlete development program</span>' : '';
      return '<div class="admin-field prog-row"><span><strong>' + esc(row.label) + '</strong>' + expansion + tierNote(row.tierable) + '</span>' + counts + '</div>';
    }).join('');
    var tierChips = (p.tiers || []).map(function (t) { return '<span class="chip">' + esc(t.label) + '</span>'; }).join('');
    var teamChips = (p.teams || []).map(function (t) { return '<span class="chip">' + esc(t.label) + '</span>'; }).join('');
    return '<section class="admin-section">' +
      '<h2>Programs</h2><p class="lede">The program, tier, and team taxonomy. A tier changes the single tuition rate on the 2×/week track; a team is a separate one-time per-season add-on.</p>' +
      '<div class="card"><h3>Primary programs</h3><div class="stack">' + (progRows || '<p class="quiet">No programs.</p>') + '</div></div>' +
      '<div class="card"><h3>Tiers</h3><div class="chips">' + (tierChips || '<span class="meta">None</span>') + '</div></div>' +
      '<div class="card"><h3>Teams</h3><div class="chips">' + (teamChips || '<span class="meta">None</span>') + '</div></div>' +
      '<div class="card admin-link"><strong>Pricing &amp; plans</strong>' +
      '<p class="meta">Prices, names, and activation for concrete plans and add-ons are managed in the <strong>Plan catalog</strong> — this console links there rather than keeping a second pricing model.</p>' +
      '<button type="button" class="big" data-act="admin-catalog">Open the Plan catalog</button></div></section>' +
      membershipConfigHtml();
  }

  function adminTaxTab(d) {
    var tax = d.taxRates || {};
    var rates = tax.rates || [];
    var cats = tax.taxableCategories || [];
    var rows = rates.map(function (r) {
      var bps = Number(r.rateBps) || 0;
      var pct = (typeof r.ratePercent === 'number') ? r.ratePercent : (bps / 100);
      var charging = r.active !== false && bps > 0;
      var badge = charging
        ? '<span class="badge">' + esc(pct.toFixed(2)) + '% tax</span>'
        : '<span class="badge off">No tax · 0%</span>';
      return '<article class="card admin-tax">' +
        '<div class="split"><div><strong>' + esc(adminSchoolName(r.locationId)) + '</strong>' +
        '<span class="meta">' + esc(r.locationId) + (r.jurisdiction ? ' · ' + esc(r.jurisdiction) : '') + '</span></div>' + badge + '</div>' +
        '<div class="admin-tax-grid">' +
        '<label>Rate %<input type="text" inputmode="decimal" value="' + (bps ? esc(pct.toFixed(2)) : '') + '" placeholder="0.00" disabled></label>' +
        '<label>Jurisdiction<input type="text" value="' + esc(r.jurisdiction || '') + '" placeholder="WI 5% + Dane 0.5%" disabled></label>' +
        '<label>Effective date<input type="date" value="' + esc(r.effectiveOn || '') + '" disabled></label>' +
        '<label class="admin-tax-active"><input type="checkbox"' + (charging ? ' checked' : '') + ' disabled> Active</label>' +
        '</div>' +
        '<div class="pipe-actions"><button type="button" class="big" disabled title="Enable writes to set this rate">Save rate</button></div>' +
        '</article>';
    }).join('');
    var catRows = cats.map(function (c) {
      return '<div class="admin-field prog-row"><span>' + esc(c.label) + '</span>' +
        '<span class="badge' + (c.taxable ? '' : ' off') + '">' + (c.taxable ? 'Taxable' : 'Exempt') + '</span></div>';
    }).join('');
    return '<section class="admin-section">' +
      '<h2>Sales tax</h2><p class="lede">Per-school sales-tax rate (basis points, stored in <code>tax_rates</code>). A school with no rate charges 0% — tax stays inert until a rate is set. Tuition is exempt; tangible retail is taxable.</p>' +
      '<div class="stack admin-tax-list">' + (rows || '<p class="quiet">No schools.</p>') + '</div>' +
      '<div class="card"><h3>What’s taxable</h3>' +
      '<p class="meta">Read-only reference from the receipt engine. Each receipt line is taxed from this map, tax is always stated separately, and taxability is never guessed from text.</p>' +
      '<div class="stack">' + (catRows || '<p class="quiet">No categories.</p>') + '</div></div>' +
      '</section>';
  }

  function policyState(school) {
    var lib = window.CrmGymdeskSettings;
    if (!lib) return null;
    if (!ui.policyDrafts) ui.policyDrafts = {};
    if (!ui.policyDrafts[school]) ui.policyDrafts[school] = lib.canonical(school);
    return ui.policyDrafts[school];
  }

  function adminSchoolList() {
    return (data.schools || []).map(function (school) { return { id: school.id, name: school.name }; });
  }

  function adminSchoolId() {
    var lib = window.CrmGymdeskSettings;
    var id = ui.adminSchool && lib && lib.bookingSettings(ui.adminSchool) ? ui.adminSchool : 'waunakee';
    ui.adminSchool = id;
    return id;
  }

  function adminSchoolChips() {
    var lib = window.CrmGymdeskSettings;
    if (!lib) return '';
    return lib.schoolChipsHtml({ locationId: adminSchoolId(), schools: adminSchoolList() });
  }

  var POLICY_VIEW = {
    bookings: { draft: 'booking', html: 'bookingsHtml' },
    membership: { draft: 'membership', html: 'membershipHtml' },
    attendance: { draft: 'attendance', html: 'attendanceHtml' },
    billing: { draft: 'billing', html: 'billingHtml' },
    leads: { draft: 'leads', html: 'leadsHtml' },
    absence: { draft: 'membership', html: 'absenceHtml' },
    shop: { draft: 'shop', html: 'shopHtml' },
    email: { draft: 'email', html: 'emailHtml' },
  };

  function adminPolicyHtml(panel) {
    var lib = window.CrmGymdeskSettings;
    var view = POLICY_VIEW[panel];
    if (!lib || !view || !lib[view.html]) return '<section class="admin-section"><p class="quiet">Settings did not load.</p></section>';
    var id = adminSchoolId();
    var state = policyState(id);
    var opts = {
      locationId: id,
      schools: adminSchoolList(),
      draft: state[view.draft],
      notices: state.membership && state.membership.notices,
      omitChips: true,
    };
    return lib[view.html](opts);
  }

  // GymDesk roster migration importer (Admin → GymDesk import). Paste a GymDesk export
  // (families + members JSON), run a DRY-RUN preview (create vs update), then import when
  // GYMDESK_IMPORT_ENABLED is on. Idempotent via external_ids; nothing charges.
  var GD_IMPORT_SAMPLE = '{\n  "families": [{ "gymdeskId": "fam-1", "name": "Nguyen" }],\n  "members": [\n    { "gymdeskId": "mem-1", "familyGymdeskId": "fam-1", "firstName": "Riley", "lastName": "Nguyen", "locationId": "waunakee", "status": "active", "birthDate": "2016-05-01" }\n  ],\n  "classes": [\n    { "gymdeskId": "cls-1", "locationId": "waunakee", "program": "taekwondo", "title": "Little Tigers", "weekday": "monday", "startLocal": "16:30", "durationMin": 45, "capacity": 20 }\n  ],\n  "ranks": [\n    { "gymdeskId": "re-1", "memberGymdeskId": "mem-1", "program": "songahm", "rank": "Orange", "awardedOn": "2025-03-01" }\n  ],\n  "attendance": [\n    { "gymdeskId": "at-1", "memberGymdeskId": "mem-1", "locationId": "waunakee", "attendedOn": "2025-06-01", "status": "present" }\n  ],\n  "notes": [\n    { "gymdeskId": "nt-1", "memberGymdeskId": "mem-1", "body": "Works hard; aiming for green belt." }\n  ],\n  "products": [\n    { "sku": "tkd-belt-white", "name": "White Belt", "brand": "lvlup", "category": "belts", "description": "Standard white belt", "priceCents": 500, "fulfillmentModes": ["studio_pickup"] }\n  ]\n}';
  function adminImportTab() {
    var live = uiLib.dataMode() === 'live' && uiLib.token();
    var p = ui.gdImportPreview, pv = p && p.preview;
    var tile = function (label, s) { return '<div class="card"><div class="meta">' + label + '</div><div class="price">' + s.create + ' new · ' + s.update + ' update</div></div>'; };
    var totTile = function (label, s) { return '<div class="card"><div class="meta">' + label + '</div><div class="price">' + s.total + ' row' + (s.total === 1 ? '' : 's') + '</div></div>'; };
    var previewHtml = pv
      ? '<div class="tiles">' + (pv.families ? tile('Families', pv.families) : '') + (pv.members ? tile('Members', pv.members) : '') + (pv.classes ? tile('Classes', pv.classes) : '') +
        (pv.ranks ? totTile('Belt history', pv.ranks) : '') + (pv.attendance ? totTile('Attendance', pv.attendance) : '') + (pv.notes ? totTile('Notes', pv.notes) : '') + (pv.products ? totTile('Products', pv.products) : '') + '</div>'
      : '';
    return '<h2>Import from GymDesk</h2>' +
      (live ? '<p class="lede">Paste a GymDesk export to see what is new and what would change.</p>' : '<p class="lede">Paste a GymDesk export — a roster (families + members) and/or the class schedule. A dry run previews exactly what would be created or updated before anything is written. Re-running updates records instead of duplicating them.</p>') +
      '<div class="card">' +
      '<label>Export JSON<textarea id="gd-import" rows="10" placeholder="' + (live ? '' : esc(GD_IMPORT_SAMPLE)) + '">' + esc(ui.gdImportText) + '</textarea></label>' +
      '<div class="pipe-actions">' + (live ? '' : '<button type="button" class="big" data-act="gd-sample">Load sample</button>') +
      '<button type="button" class="big primary" data-act="gd-preview"' + (ui.gdImportBusy ? ' disabled' : '') + '>' + (ui.gdImportBusy ? 'Checking…' : (live ? 'Check families and members' : 'Preview roster (dry run)')) + '</button>' +
      '<button type="button" class="big" data-act="gd-preview-classes"' + (ui.gdImportBusy ? ' disabled' : '') + '>' + (live ? 'Check classes' : 'Preview classes (dry run)') + '</button>' +
      '<button type="button" class="big" data-act="gd-preview-history"' + (ui.gdImportBusy ? ' disabled' : '') + '>' + (live ? 'Check history' : 'Preview history (dry run)') + '</button></div>' +
      (ui.gdImportError ? '<p class="note">' + esc(ui.gdImportError) + '</p>' : '') +
      previewHtml +
      '<p class="meta">' + (live ? 'This compares the file with who is already here. It writes nothing. The import itself is not run from this page.' : 'Connect live data to preview against your real roster.') + '</p>' +
      '</div>';
  }
  function gdImportPreviewRun() {
    if (ui.gdImportBusy) return;
    ui.gdImportError = '';
    var parsed;
    try { parsed = JSON.parse(ui.gdImportText || ''); } catch (e) { ui.gdImportError = 'That is not valid JSON.'; render(); return; }
    if (uiLib.dataMode() !== 'live' || !uiLib.token()) { ui.gdImportError = 'Preview is live-data only.'; render(); return; }
    ui.gdImportBusy = true; render();
    parsed.dryRun = true;
    uiLib.api('/v1/import/gymdesk', { method: 'POST', body: parsed }).then(function (res) {
      ui.gdImportBusy = false;
      if (res.ok && res.body && res.body.preview) { ui.gdImportPreview = res.body; toast('ok', 'Checked. Nothing was written.'); }
      else ui.gdImportError = (res.body && res.body.error && res.body.error.message) || 'Could not preview the import.';
      render();
    });
  }
  function gdClassPreviewRun() {
    if (ui.gdImportBusy) return;
    ui.gdImportError = '';
    var parsed;
    try { parsed = JSON.parse(ui.gdImportText || ''); } catch (e) { ui.gdImportError = 'That is not valid JSON.'; render(); return; }
    if (uiLib.dataMode() !== 'live' || !uiLib.token()) { ui.gdImportError = 'Preview is live-data only.'; render(); return; }
    ui.gdImportBusy = true; render();
    parsed.dryRun = true;
    uiLib.api('/v1/import/gymdesk/classes', { method: 'POST', body: parsed }).then(function (res) {
      ui.gdImportBusy = false;
      if (res.ok && res.body && res.body.preview) { ui.gdImportPreview = res.body; toast('ok', 'Classes checked. Nothing was written.'); }
      else ui.gdImportError = (res.body && res.body.error && res.body.error.message) || 'Could not preview the class import.';
      render();
    });
  }
  function gdHistoryPreviewRun() {
    if (ui.gdImportBusy) return;
    ui.gdImportError = '';
    var parsed;
    try { parsed = JSON.parse(ui.gdImportText || ''); } catch (e) { ui.gdImportError = 'That is not valid JSON.'; render(); return; }
    if (uiLib.dataMode() !== 'live' || !uiLib.token()) { ui.gdImportError = 'Preview is live-data only.'; render(); return; }
    ui.gdImportBusy = true; render();
    parsed.dryRun = true;
    uiLib.api('/v1/import/gymdesk/history', { method: 'POST', body: parsed }).then(function (res) {
      ui.gdImportBusy = false;
      if (res.ok && res.body && res.body.preview) { ui.gdImportPreview = res.body; toast('ok', 'History checked. Nothing was written.'); }
      else ui.gdImportError = (res.body && res.body.error && res.body.error.message) || 'Could not preview the history import.';
      render();
    });
  }

  // Rank-gated content library admin (Admin → Content). List items + add one with a
  // minimum rank. Backend: GET/POST /v1/content. Writes gated by CONTENT_LIBRARY_ENABLED.
  function contentAdminLive() { return uiLib.dataMode() === 'live' && uiLib.token(); }
  function loadContentAdmin() {
    if (!contentAdminLive() || ui.contentLoaded) return;
    ui.contentLoaded = true;
    uiLib.api('/v1/content').then(function (res) {
      if (res.ok && res.body && res.body.items) { ui.contentItems = res.body.items; render(); }
    });
  }
  function adminContentTab() {
    if (contentAdminLive()) loadContentAdmin();
    var items = contentAdminLive() ? (ui.contentItems || []) : [
      { id: 'd1', title: 'Front stance — fundamentals', kind: 'video', system: 'shared', minRankIndex: 0, active: true },
      { id: 'd2', title: 'Blue-belt form walkthrough', kind: 'video', system: 'taekwondo', minRankIndex: 40, active: true },
    ];
    var f = ui.contentForm;
    var kinds = ['video', 'document', 'link'], systems = ['shared', 'taekwondo', 'tigers', 'mini_tigers'];
    var opt = function (list, val) { return list.map(function (x) { return '<option value="' + x + '"' + (val === x ? ' selected' : '') + '>' + esc(x) + '</option>'; }).join(''); };
    var list = items.length ? items.map(function (it) {
      return '<div class="split content-row"><span><strong>' + esc(it.title) + '</strong> <span class="badge">' + esc(it.kind) + '</span> <span class="badge">' + esc(it.system) + '</span></span>' +
        '<span class="meta">unlocks at rank ' + (it.minRankIndex || 0) + (it.lockedForRank === true ? ' · locked' : '') + '</span></div>';
    }).join('') : '<p class="quiet">No content items yet.</p>';
    return '<h2>Content library</h2>' +
      '<p class="lede">Videos, documents and links that unlock as students rank up. Members see only what their rank has reached.</p>' +
      '<div class="card"><div class="content-list">' + list + '</div></div>' +
      '<div class="card"><h3>Add an item</h3>' +
      '<label>Title<input id="ct-title" value="' + esc(f.title) + '" data-act="ct-field" data-field="title"></label>' +
      '<div class="plan-fields"><label>Kind<select id="ct-kind" data-act="ct-field" data-field="kind">' + opt(kinds, f.kind) + '</select></label>' +
      '<label>Belt system<select id="ct-system" data-act="ct-field" data-field="system">' + opt(systems, f.system) + '</select></label>' +
      '<label>Unlocks at rank index<input id="ct-rank" inputmode="numeric" value="' + esc(String(f.minRankIndex)) + '" data-act="ct-field" data-field="minRankIndex"></label></div>' +
      '<label>Vimeo id or URL<input id="ct-url" value="' + esc(f.url) + '" data-act="ct-field" data-field="url" placeholder="vimeo id, or https://…"></label>' +
      '<button type="button" class="big primary" data-act="ct-add"' + (ui.contentBusy ? ' disabled' : '') + '>Add to library</button>' +
      '<p class="meta">Gated off (<code>CONTENT_LIBRARY_ENABLED=0</code>). While off, nothing is saved.</p></div>';
  }
  function addContentItem() {
    if (ui.contentBusy) return;
    var f = ui.contentForm;
    if (!String(f.title).trim()) { toast('bad', 'Give the item a title.'); return; }
    if (!contentAdminLive()) { toast('ok', 'Content admin is live-data only.'); return; }
    var body = { title: f.title, kind: f.kind, system: f.system, minRankIndex: parseInt(f.minRankIndex, 10) || 0 };
    if (/^https?:\/\//i.test(f.url)) body.url = f.url; else if (f.url) body.vimeoId = f.url;
    ui.contentBusy = true; render();
    uiLib.api('/v1/content', { method: 'POST', body: body }).then(function (res) {
      ui.contentBusy = false;
      if (res.ok && res.body && res.body.disabled) toast('ok', 'Content library is gated off (CONTENT_LIBRARY_ENABLED=0). Nothing was saved.');
      else if (res.ok && res.body && res.body.item) { ui.contentForm = { title: '', kind: 'video', system: 'shared', minRankIndex: 0, url: '', vimeoId: '' }; ui.contentLoaded = false; toast('ok', 'Added to the library.'); }
      else toast('bad', (res.body && res.body.error && res.body.error.message) || 'Could not add the item.');
      render();
    });
  }

  // AI concierge "Milo" admin (Admin → Milo). Configure the bot (on/off, booking link,
  // offer, follow-up cap, active hours) and test what it would reply. Backend:
  // GET/PUT /v1/concierge/config, POST /v1/concierge/handle. Writes gated by CONCIERGE_ENABLED.
  function senseiLive() { return uiLib.dataMode() === 'live' && uiLib.token(); }
  var SENSEI_SCHOOLS = [['waunakee', 'Waunakee'], ['eastmad', 'East Madison'], ['verona', 'Verona'], ['deforest', 'DeForest'], ['goninjaW', 'Go Ninja Waunakee'], ['goninjaV', 'Go Ninja Verona']];
  function loadMiloConfig() {
    var s = ui.senseiSchool;
    if (!senseiLive() || ui.senseiLoaded[s]) { if (!ui.senseiForm) ui.senseiForm = { enabled: false, bookingLink: '', offer: '', followupCap: 3, hoursAlways: true, hoursStart: '09:00', hoursEnd: '21:00' }; return; }
    ui.senseiLoaded[s] = true;
    uiLib.api('/v1/concierge/config?location=' + encodeURIComponent(s)).then(function (res) {
      if (res.ok && res.body && res.body.config) {
        var c = res.body.config, h = c.activeHours || {};
        ui.senseiForm = { enabled: !!c.enabled, bookingLink: c.bookingLink || '', offer: c.offer || '', followupCap: c.followupCap || 3, hoursAlways: h.always !== false, hoursStart: h.start || '09:00', hoursEnd: h.end || '21:00' };
        render();
      }
    });
  }
  function adminMiloTab() {
    loadMiloConfig();
    var f = ui.senseiForm || { enabled: false, bookingLink: '', offer: '', followupCap: 3, hoursAlways: true, hoursStart: '09:00', hoursEnd: '21:00' };
    var sel = '<select id="sn-school" data-act="sn-school">' + SENSEI_SCHOOLS.map(function (s) { return '<option value="' + s[0] + '"' + (ui.senseiSchool === s[0] ? ' selected' : '') + '>' + esc(s[1]) + '</option>'; }).join('') + '</select>';
    var r = ui.senseiResult;
    var resultHtml = r ? '<div class="card sn-result"><div class="meta">Decision: <strong>' + esc(r.action) + '</strong> · ' + esc(r.reason) + '</div>' +
      (r.draft ? '<p class="sn-draft">' + esc(r.draft) + '</p>' : '<p class="quiet">Milo would stay quiet here.</p>') +
      '<p class="meta">' + (r.sent === false ? 'Preview only — nothing was sent.' : '') + '</p></div>' : '';
    return '<h2>Milo — AI front desk</h2>' +
      '<p class="lede">Milo answers an inbound lead, qualifies them, and offers a free intro — and auto-pauses the moment a human replies. Configure it per school and test what it would say.</p>' +
      '<div class="split"><label>School' + sel + '</label></div>' +
      '<div class="card"><h3>Settings</h3>' +
      '<label class="sn-check"><input type="checkbox"' + (f.enabled ? ' checked' : '') + ' data-act="sn-field" data-field="enabled"> Milo is on for this school</label>' +
      '<label>Booking link<input value="' + esc(f.bookingLink) + '" data-act="sn-field" data-field="bookingLink" placeholder="https://…"></label>' +
      '<label>Offer line<input value="' + esc(f.offer) + '" data-act="sn-field" data-field="offer" placeholder="Two free weeks!"></label>' +
      '<div class="plan-fields"><label>Follow-up cap<input inputmode="numeric" value="' + esc(String(f.followupCap)) + '" data-act="sn-field" data-field="followupCap"></label>' +
      '<label class="sn-check"><input type="checkbox"' + (f.hoursAlways ? ' checked' : '') + ' data-act="sn-field" data-field="hoursAlways"> Answer 24/7</label></div>' +
      (f.hoursAlways ? '' : '<div class="plan-fields"><label>Open<input type="time" value="' + esc(f.hoursStart) + '" data-act="sn-field" data-field="hoursStart"></label><label>Close<input type="time" value="' + esc(f.hoursEnd) + '" data-act="sn-field" data-field="hoursEnd"></label></div>') +
      '<button type="button" class="big primary" data-act="sn-save"' + (ui.senseiBusy ? ' disabled' : '') + '>Save Milo settings</button>' +
      '<p class="meta">Gated off (<code>CONCIERGE_ENABLED=0</code>). While off, settings don’t save and Milo sends nothing.</p></div>' +
      '<div class="card"><h3>Test a message</h3>' +
      '<label>A lead texts in<input id="sn-test" value="' + esc(ui.senseiTest) + '" data-act="sn-testfield"></label>' +
      '<button type="button" class="big" data-act="sn-test-run"' + (ui.senseiBusy ? ' disabled' : '') + '>See what Milo would reply</button>' +
      resultHtml + '</div>';
  }
  function saveMiloConfig() {
    if (ui.senseiBusy) return;
    if (!senseiLive()) { toast('ok', 'Milo config is live-data only.'); return; }
    var f = ui.senseiForm;
    var body = { locationId: ui.senseiSchool, enabled: !!f.enabled, bookingLink: f.bookingLink, offer: f.offer, followupCap: parseInt(f.followupCap, 10) || 0,
      activeHours: f.hoursAlways ? { always: true } : { always: false, start: f.hoursStart, end: f.hoursEnd } };
    ui.senseiBusy = true; render();
    uiLib.api('/v1/concierge/config', { method: 'PUT', body: body }).then(function (res) {
      ui.senseiBusy = false;
      if (res.ok && res.body && res.body.disabled) toast('ok', 'Milo is gated off (CONCIERGE_ENABLED=0). Nothing was saved.');
      else if (res.ok && res.body && res.body.config) { ui.senseiLoaded[ui.senseiSchool] = false; toast('ok', 'Milo settings saved.'); }
      else toast('bad', (res.body && res.body.error && res.body.error.message) || 'Could not save.');
      render();
    });
  }
  function runMiloTest() {
    if (ui.senseiBusy) return;
    if (!senseiLive()) { toast('ok', 'The tester is live-data only.'); return; }
    ui.senseiBusy = true; render();
    uiLib.api('/v1/concierge/handle', { method: 'POST', body: { locationId: ui.senseiSchool, channel: 'sms', from: '+15550000000', body: ui.senseiTest } }).then(function (res) {
      ui.senseiBusy = false;
      if (res.ok && res.body && res.body.action) ui.senseiResult = res.body;
      else toast('bad', (res.body && res.body.error && res.body.error.message) || 'Could not run the test.');
      render();
    });
  }

  function adminSettingsView() {
    if (settingsDesk()) return settingsDesk().page(settingsCtx());
    if (!isAdminStaff()) {
      return hqBackNav('members') + '<h1>Admin · Settings</h1><p class="lede">This console is for administrators only.</p>';
    }
    var d = adminData();
    var tabIds = ['staff', 'locations', 'programs', 'tax', 'bookings', 'membership', 'attendance', 'billing', 'leads', 'absence', 'shop', 'email', 'content', 'sensei', 'import'];
    var tab = tabIds.indexOf(ui.adminTab) >= 0 ? ui.adminTab : 'staff';
    var tabBtn = function (id, label) {
      return '<button type="button" role="tab" class="' + (tab === id ? 'on' : '') + '" data-act="admin-tab" data-tab="' + id + '" aria-selected="' + (tab === id ? 'true' : 'false') + '">' + esc(label) + '</button>';
    };
    var body = tab === 'locations' ? adminLocationsTab(d)
      : (tab === 'programs' ? adminProgramsTab(d)
        : (tab === 'tax' ? adminTaxTab(d)
          : (tab === 'import' ? adminImportTab()
            : (tab === 'content' ? adminContentTab()
              : (tab === 'sensei' ? adminMiloTab()
                : (POLICY_VIEW[tab] ? adminPolicyHtml(tab) : adminStaffTab(d)))))));
    var liveNote = d.sample
      ? 'Sample data shown.'
      : 'Staff, locations, programs, and sales-tax rates are live reads. GymDesk-style policy on this page is sample.';
    var schoolPick = POLICY_VIEW[tab] ? adminSchoolChips() : '';
    // One nav, grouped: who-and-what the owner manages, then each school's GymDesk-style policy.
    return hqBackNav('settings') +
      '<h1>Admin · Settings</h1><p class="lede">Manage staff access, locations, programs, sales tax, and each school’s settings. Admin-only. ' + liveNote + '</p>' +
      schoolPick +
      adminGatedNote() +
      '<div class="segment admin-tabs" role="tablist" aria-label="Access &amp; catalog">' +
      tabBtn('staff', 'Staff access') + tabBtn('locations', 'Locations') + tabBtn('programs', 'Programs') +
      tabBtn('tax', 'Sales tax') + '</div>' +
      '<div class="segment admin-tabs admin-tabs-policy" role="tablist" aria-label="School policy">' +
      tabBtn('bookings', 'Bookings') + tabBtn('membership', 'Membership') +
      tabBtn('attendance', 'Attendance') + tabBtn('billing', 'Billing') + tabBtn('leads', 'Leads') +
      tabBtn('absence', 'Absence') + tabBtn('shop', 'Pro shop') + tabBtn('email', 'Email') + tabBtn('content', 'Content') + tabBtn('sensei', 'Milo (AI)') + tabBtn('import', 'GymDesk import') + '</div>' +
      body;
  }

  var PIPE_TX_LABEL = {
    'book-trial': 'Trial booked (preview)', convert: 'Converted to member (preview)',
    hold: 'Placed on hold (preview)', resume: 'Resumed (preview)',
    cancel: 'Canceled (preview)', reactivate: 'Reactivated (preview)',
  };

  /** The live enrollment form. With a lead it opens filled in, so a trial becomes a member with a membership. `kind` 'trial' opens the lead form. */
  /** After School on the Go Ninja side has a limit and its own price, so Enroll hands over to that form. */
  function afterSchoolForm() {
    var form = window.CrmAfterSchoolSpots;
    if (sideNow() !== 'goninja' || !form || !window.CrmAfterSchool.on(gnCtx())) return null;
    var body = window.CrmAfterSchool.data(gnCtx()).body;
    return body && body.spots && body.may.add ? function () { if (openNinjaHash('#afterschool')) go('#afterschool'); form.openAdd(gnCtx()); } : null;
  }

  function openEnrollment(leadId, kind) {
    var lead = leadId ? ((ui.pipelineLive && ui.pipelineLive.rows) || []).concat(ui.liveLeads || [], ui.foundLead || []).filter(function (row) { return row.id === leadId; })[0] : null;
    window.CrmEnrollLive.open({
      api: uiLib.api, apiBase: uiLib.apiBase, today: store.today, mayCash: mayCash(), reload: function () {
        pullLiveMembers();
        if (leadId) pullPipeline();
        // The Memberships page counts who is on each price.
        if (ui.tab === 'memberships' && membershipsDesk()) { membershipsDesk().open(ui); render(); }
      },
      schools: schoolOptions().filter(function (row) { return row.id !== 'all'; }),
      openProfile: function (id) { openMember(id); },
      afterSchool: afterSchoolForm(),
      leadSaved: function () { if (ui.peopleView === 'pipeline') { ui.pipelineLive = null; pullPipeline(); } pullLiveDesk(); if (window.CrmFirstClass) firstCtx().changed(); render(); },
    }, (lead && (lead.locationId || lead.school)) || schoolId(), leadId, kind);
  }

  function pipeTransition(tx, id) {
    if (!tx || !id) return;
    if (liveDesk() && tx === 'convert') { openEnrollment(id); return; }
    if (window.CrmPipeStep && (liveDesk() || tx === 'cancel')) {
      window.CrmPipeStep.open(ui, tx, id, store.today);
      ui.holdScroll = true;
      render();
      var step = ui.drawer === id ? document.getElementById('part-step') : null;
      if (step && step.scrollIntoView) step.scrollIntoView({ block: 'center' });
      return;
    }
    ui.pipelineBusy = id;
    if (uiLib.dataMode() !== 'live' || !uiLib.token()) {
      toast('ok', (PIPE_TX_LABEL[tx] || 'Updated') + '. Pipeline edits are gated off — nothing charged.');
      return;
    }
    var body = { leadId: id, memberId: id };
    if (tx === 'book-trial') body.trialOn = rules.addDays(store.today, 3);
    if (tx === 'hold') body.reason = 'schedule';
    if (tx === 'cancel') body.reason = 'preview cancel';
    uiLib.api('/v1/members/pipeline/' + tx, { method: 'POST', body: body }).then(function (res) {
      if (res.status === 503) toast('ok', 'Pipeline edits are gated off (members_pipeline_disabled). Nothing charged.');
      else if (res.ok) { toast('ok', (PIPE_TX_LABEL[tx] || 'Updated') + '. Nothing charged.'); pullPipeline(); }
      else if (res.status === 409) toast('bad', 'That transition is not valid from this stage.');
      else toast('bad', 'The sandbox did not accept that change. Nothing charged.');
    });
  }

  function socialUpload() {
    ui.socialMedia = (document.getElementById('social-media') || {}).value || '';
    ui.socialCaption = (document.getElementById('social-caption') || {}).value || '';
    ui.socialContext = (document.getElementById('social-context') || {}).value || '';
    var media = ui.socialMedia.trim();
    if (!media) { toast('bad', 'Add a media reference (a path or URL, not the file bytes).'); return; }
    if (/^data:|;base64,/i.test(media)) { toast('bad', 'Use a storage path or URL, not inline file data.'); return; }
    var brand = ui.socialBrand === 'GO NINJA' ? 'goninja' : 'lvlup';
    if (uiLib.dataMode() !== 'live' || !uiLib.token()) {
      toast('ok', 'Added to the sample queue. Nothing posts — the owner approves first.');
      ui.socialMedia = ''; ui.socialCaption = ''; ui.socialContext = '';
      ui.socialTab = 'queue';
      render();
      return;
    }
    uiLib.api('/v1/social/submissions', { method: 'POST', body: { brand: brand, mediaRefs: [media], caption: ui.socialCaption, note: ui.socialContext } }).then(function (res) {
      if (res.ok || res.status === 201) { toast('ok', 'Uploaded to the queue. Nothing posts until the owner approves.'); ui.socialMedia = ''; ui.socialCaption = ''; ui.socialContext = ''; ui.socialTab = 'queue'; pullSocial(); }
      else toast('bad', 'The sandbox did not accept the upload. Nothing posted.');
    });
  }

  function socialSend(id) {
    if (uiLib.dataMode() !== 'live' || !uiLib.token()) { toast('ok', 'Sent for approval (preview). Social posting is gated off.'); return; }
    uiLib.api('/v1/social/submissions/' + encodeURIComponent(id) + '/dispatch', { method: 'POST' }).then(function (res) {
      if (res.ok) { toast('ok', 'Sent to the edit/approval flow. Nothing posted.'); pullSocial(); }
      else toast('ok', 'Social posting is gated off. Nothing posted.');
    });
  }

  function socialApprove(id, decision) {
    decision = decision === 'reject' ? 'reject' : 'approve';
    if (uiLib.dataMode() !== 'live' || !uiLib.token()) {
      toast('ok', (decision === 'reject' ? 'Rejected' : 'Approved') + ' (preview). Posting is gated off — nothing is published.');
      return;
    }
    var body = { decision: decision };
    if (decision === 'reject') body.reason = 'preview reject';
    uiLib.api('/v1/social/submissions/' + encodeURIComponent(id) + '/approve', { method: 'POST', body: body }).then(function (res) {
      if (res.ok) { toast('ok', (decision === 'reject' ? 'Rejected' : 'Approved') + '. Nothing posted — gated off.'); pullSocial(); }
      else toast('bad', 'That approval needs owner/admin access, or the sandbox declined it.');
    });
  }

  function audResolve() {
    // The live desk filters its own loaded roster, so the count and Add all use the same list.
    if (uiLib.dataMode() !== 'live' || liveDesk() || !uiLib.token()) { ui.audPreview = audResolveSample(); render(); return; }
    var scope = store.schoolScope || 'all';
    var filter = {
      location: (ui.audSchool && ui.audSchool !== 'all') ? ui.audSchool : (scope === 'all' ? 'all' : scope),
      programs: ui.audProgram === 'all' ? [] : [ui.audProgram],
      ranks: ui.audRank === 'all' ? [] : [ui.audRank],
      ageMin: ui.audAgeMin ? Number(ui.audAgeMin) : null,
      ageMax: ui.audAgeMax ? Number(ui.audAgeMax) : null,
      status: 'active',
    };
    var includeIds = ui.basket.map(function (b) { return b.memberId; });
    uiLib.api('/v1/audience/resolve', { method: 'POST', body: { filter: filter, includeIds: includeIds } }).then(function (res) {
      if (res.ok && res.body && res.body.counts) ui.audPreview = res.body;
      else ui.audPreview = audResolveSample();
      render();
    });
  }

  function audBasketToggle(id, name, tag) {
    if (!id) return;
    captureMsgDraft();
    var at = -1;
    ui.basket.forEach(function (b, i) { if (b.memberId === id) at = i; });
    if (at >= 0) ui.basket.splice(at, 1);
    else if (tag) ui.basket.push({ memberId: id, name: name || id, tag: tag });
    else ui.basket.push({ memberId: id, name: name || id });
    ui.audPreview = null;
    ui.holdScroll = true;
    render();
  }

  // Keep the in-progress message text across re-renders (the composer textarea is
  // not re-read on every keystroke).
  function captureMsgDraft() {
    var b = document.getElementById('msg-body');
    var typedBox = document.getElementById('msg-typed');
    if (typedBox && ui.msgTyped) ui.msgTyped.value = typedBox.value;
    if (b) ui.msgBody = b.value;
    var s = document.getElementById('msg-subject');
    if (s) ui.msgSubject = s.value;
  }

  function msgDraft() {
    var channel = ui.audChannel === 'sms' ? 'sms' : 'email';
    return { channel: channel, subject: channel === 'email' ? (ui.msgSubject || '').trim() : '', body: (ui.msgBody || '').trim() };
  }

  /** One phone or email picked on a profile. It lapses when the channel or the list changes. */
  function onlyDestination() {
    var only = ui.msgOnly;
    if (!only || (ui.basket || []).length !== 1 || ui.basket[0].memberId !== only.memberId) return null;
    return (only.address.indexOf('@') > 0) === (ui.audChannel !== 'sms') ? only : null;
  }

  function reviewKey() {
    var typed = composeTyped();
    if (typed) return 'typed:' + (typed.value || '').trim() + '|' + typedSchool() + '|' + window.CrmMessageSend.draftKey(msgDraft());
    return ((onlyDestination() || {}).address || '') + window.CrmMessageSend.draftKey(msgDraft()) + (ui.basket || []).map(function (b) { return b.memberId; }).join(',');
  }

  /** The open review, dropped as soon as the text, channel, or recipients change. */
  function currentReview() {
    if (ui.msgReview && !ui.msgReview.busy && ui.msgReview.key !== reviewKey()) ui.msgReview = null;
    return ui.msgReview;
  }

  function reviewLiveMessage() {
    if (ui.msgChecking || (ui.msgReview && ui.msgReview.busy)) return;
    var draft = msgDraft();
    var key = reviewKey();
    var textKey = window.CrmMessageSend.draftKey(draft);
    if (ui.msgSendKey !== textKey) { ui.msgSendKey = textKey; ui.msgSendId = window.CrmMessageSend.newId(); }
    ui.msgChecking = true;
    ui.holdScroll = true;
    render();
    var typed = composeTyped();
    var asked = typed
      ? window.CrmMessageSend.review(uiLib.api, draft, ui.msgSendId, [], null, { value: (typed.value || '').trim(), locationId: typedSchool() })
      : window.CrmMessageSend.review(uiLib.api, draft, ui.msgSendId, ui.basket.map(function (b) { return b.memberId; }), (onlyDestination() || {}).address);
    asked.then(function (res) {
      ui.msgChecking = false;
      captureMsgDraft();
      ui.holdScroll = true;
      if (!res.ok) { toast('bad', res.message); return; }
      ui.msgReview = { key: key, draft: draft, plan: res.plan, busy: false, done: 0 };
      render();
    });
  }

  function confirmLiveMessage() {
    captureMsgDraft();
    var review = currentReview();
    if (!review) { toast('bad', 'The message or list changed. Review it again before sending.'); return; }
    if (review.busy) return;
    review.busy = true;
    ui.holdScroll = true;
    render();
    window.CrmMessageSend.send(uiLib.api, review.draft, ui.msgSendId, review.plan, function (done) {
      review.done = done;
      ui.holdScroll = true;
      render();
    }).then(function (out) {
      ui.msgReview = null;
      var keep = {};
      out.failedIds.concat(out.leftIds).forEach(function (id) { keep[id] = true; });
      if (review.plan.typedSend) {
        // A typed number or address: it stays in the box until it has gone, so a second try is one tap.
        var went = out.done > 0 && !out.failedIds.length && !out.leftIds.length;
        if (went) { ui.msgTyped = null; newMessage(); ui.msgSendKey = ''; }
        ui.holdScroll = true;
        toast(went ? 'ok' : 'bad', window.CrmMessageSend.resultText(out, review.draft.channel));
        return;
      }
      ui.basket = ui.basket.filter(function (b) { return keep[b.memberId]; });
      if (!ui.basket.length) { newMessage(); ui.msgSendKey = ''; }
      ui.holdScroll = true;
      toast(ui.basket.length ? 'bad' : 'ok', window.CrmMessageSend.resultText(out, review.draft.channel));
    });
  }

  // Live: check the recipients and open the review step. Nothing sends from here.
  // Otherwise delivery is OFF, so this only confirms what WOULD go out.
  function messageSend() {
    captureMsgDraft();
    var isText = ui.audChannel === 'sms';
    var n = ui.basket.length;
    var body = (ui.msgBody || '').trim();
    var typed = canSendLive(isText ? 'sms' : 'email') ? composeTyped() : null;
    if (typed && !(typed.value || '').trim()) { toast('bad', isText ? 'Type a mobile number first.' : 'Type an email address first.'); return; }
    if (typed && !typedSchool()) { toast('bad', 'Choose the school this is sent from.'); return; }
    if (!n && !typed) { toast('bad', 'Add at least one recipient first.'); return; }
    if (!body) { toast('bad', 'Write a message first.'); return; }
    if (pictureWait()) return;
    if (!isText && !(ui.msgSubject || '').trim()) { toast('bad', 'Add a subject first.'); return; }
    if (canSendLive(isText ? 'sms' : 'email')) { reviewLiveMessage(); return; }
    var verb = isText ? 'text' : 'email';
    var mergeLib = window.CrmMessageMerge;
    var people = composePeopleFromBasket();
    var template = (isText ? '' : (ui.msgSubject || '') + '\n') + body;
    var missing = mergeLib ? mergeLib.missingRecipients(template, people) : [];
    var ready = n - missing.length;
    if (!ready) {
      toast('bad', mergeLib ? mergeLib.missingWarning(missing) : 'A recipient is missing a name.');
      render();
      return;
    }
    var held = missing.length ? (' ' + missing.length + ' held back for a missing name.') : '';
    var sample = people.filter(function (p) { return !missing.some(function (m) { return m.id === p.id; }); })[0] || composeSamplePerson();
    var rendered = mergeLib ? mergeLib.renderStaffMessage(body, sample) : { text: body };
    toast('ok', 'Preview: would ' + verb + ' ' + ready + ' recipient' + (ready === 1 ? '' : 's') + '. Sample: ' + rendered.text + held + ' Delivery is off — nothing was sent.');
    render();
  }

  function insertComposeToken(token, fallbackId) {
    captureMsgDraft();
    var draft = document.getElementById('staff-draft');
    if (draft) ui.draft = draft.value;
    var review = document.getElementById('review-message');
    if (review) ui.reviewMessage = review.value;
    var field = window.CrmMessageCompose ? window.CrmMessageCompose.insertInto(fallbackId, token) : null;
    if (field) {
      if (field.id === 'msg-body') ui.msgBody = field.value;
      if (field.id === 'msg-subject') ui.msgSubject = field.value;
      if (field.id === 'staff-draft') ui.draft = field.value;
      if (field.id === 'review-message') ui.reviewMessage = field.value;
      if (window.CrmEventMessages) window.CrmEventMessages.keep(field);
      ui.composeFocusId = field.id;
      try { ui.composeCursor = field.selectionStart; } catch (err) { ui.composeCursor = field.value.length; }
    } else if (fallbackId === 'msg-body' || !fallbackId) {
      ui.msgBody = (ui.msgBody || '') + token;
    }
    ui.holdScroll = true;
    render();
  }

  // Bulk actions on the members-list selection. Email / Text drop the selected
  // students into the recipient basket and open the message audience on that
  // channel (preview only — never sends). Other actions are sandbox previews.
  function rosterBulk(action) {
    var members = (window.CrmSampleRoster && window.CrmSampleRoster.selectedMembers)
      ? window.CrmSampleRoster.selectedMembers(ui) : [];
    if (!members.length) { toast('bad', 'Select at least one student first.'); return; }
    var n = members.length;
    var noun = n === 1 ? 'student' : 'students';
    if (action === 'email' || action === 'sms') {
      ui.basket = ui.basket || [];
      var have = {};
      ui.basket.forEach(function (b) { have[b.memberId] = true; });
      members.forEach(function (m) {
        if (!have[m.id]) ui.basket.push({ memberId: m.id, name: ((m.first || '') + ' ' + (m.last || '')).trim() || m.id });
      });
      ui.audChannel = action === 'sms' ? 'sms' : 'email';
      ui.audPreview = null;
      ui.composeOpen = true;
      toast('ok', n + ' ' + noun + ' added to the recipient list. Nothing is sent until you press send.');
      render();
      return;
    }
    if (action === 'group') {
      toast('ok', 'Sandbox: would add ' + n + ' ' + noun + ' to a group. Nothing is saved.');
      return;
    }
    if (action === 'hold') {
      toast('ok', 'Sandbox: would place ' + n + ' ' + noun + ' on hold. Nothing is charged or changed.');
      return;
    }
  }

  function checkInPerson(id, force) {
    var who = findPerson(id);
    if (!who || !who.id) return;
    ui.cmdOpen = false;
    if (liveDesk()) { window.CrmCheckIn.start(checkInCtx(), { id: who.id, name: memberNameParts(who).name || 'This student', school: memberSchoolId(who) }); return; }
    ui.tab = 'today';
    ui.todayView = 'desk';
    if (who.card === 'expired') {
      toast('bad', 'Card expired. Ask them to update the card before you check them in.');
      return;
    }
    if (window.CrmWaivers && !force) {
      var waiverPack = window.CrmWaivers.requiredWaivers(window.CrmWaivers.contextForPerson(who));
      if (waiverPack.prompt) { ui.waiverHold = who.id; render(); return; }
    }
    ui.waiverHold = '';
    store.checkins.unshift({ personId: who.id, ok: true });
    save();
    if (uiLib.dataMode() !== 'live') { toast('ok', 'Checked in. ' + who.first + ' is here.'); return; }
    if (!uiLib.token()) { toast('ok', 'Checked in on this device. Sign in to record it on the sandbox.'); return; }
    uiLib.api('/v1/check-ins/family', {
      method: 'POST',
      body: { source: 'manual', familyId: who.familyId || '', locationId: who.school || schoolId() },
    }).then(function (res) {
      if (res.offline) toast('bad', 'Checked in on this device. The sandbox API is offline.');
      else if (!res.ok) toast('ok', 'Checked in on this device. The sandbox did not take this family. Nothing was charged.');
      else toast('ok', 'Checked in on the sandbox. Nothing was charged.');
    });
  }

  function onClick(event) {
    var newsletterEl = event.target.closest('[data-nl]');
    if (newsletterEl && window.CrmNewsletterStudio) {
      window.CrmNewsletterStudio.handle({ live: true, api: uiLib.api, render: render, toast: toast, schools: previewSchools() }, newsletterEl);
      return;
    }
    var waiverEl = event.target.closest('[data-act]');
    if (waiverEl && liveDesk() && window.CrmWaiversLive.handle(waiverEl.getAttribute('data-act'), waiverEl, staffWaiverCtx())) return;
    if (waiverEl && window.CrmWaivers && window.CrmWaivers.handle(waiverEl.getAttribute('data-act'), waiverEl, staffWaiverCtx())) return;
    var el = event.target.closest('[data-act]');
    if (!el) return;
    var act = el.getAttribute('data-act');
    if (window.CrmCheckIn && window.CrmCheckIn.handle(act, el, checkInCtx())) return;
    if (partyDesk() && partyDesk().handle(act, el, partyCtx())) return;
    if (shiftDesk() && shiftDesk().handle(act, el)) return;
    if (window.CrmPriceSheet && window.CrmPriceSheet.handle(act, el, priceCtx())) return;
    if (window.CrmBadges && window.CrmBadges.handle(act, el, priceCtx())) return;
    if (window.CrmLifeLinks && window.CrmLifeLinks.handle(act, el, priceCtx())) return;
    if (window.CrmMyLessons && window.CrmMyLessons.handle(act, el, myLessonsCtx())) return;
    if (/^sd-/.test(act) && window.CrmSide && window.CrmSide.handle(act, el, sideCtx())) return;
    if (/^(gh|ak|cd|gk|gb|gc)-/.test(act) && gnFiles().some(function (file) { return file.handle(act, el, gnCtx()); })) return;
    if (leadDesk() && leadDesk().handle(act, el, leadCtx())) return;
    if (liveDesk() && window.CrmLeadLists && window.CrmLeadLists.handle(act, el, leadCtx())) return;
    if (liveDesk() && window.CrmClassList && window.CrmClassList.handle(act, el, classListCtx())) return;
    if (window.CrmEventMessages && window.CrmEventMessages.handle(act, el, eventMessagesCtx())) return;
    if (membersList() && membersList().handle(act, el, membersListCtx())) return;
    if (window.CrmMemberEdit && window.CrmMemberEdit.handle(act, el, {
      ui: ui, api: uiLib.api, render: render, toast: toast,
      pack: function (id) { return (ui.memberDesk || {})[id]; },
      reload: function (id) { loadMemberDesk(findPerson(id)); pullLiveMembers(); },
    })) return;
    if (window.CrmPulse && window.CrmPulse.handle(act, el, pulseCtx())) return;
    if (window.CrmRetentionRadar && window.CrmRetentionRadar.handle(act, el, radarCtx())) return;
    if (window.CrmFamilyRequests && window.CrmFamilyRequests.handle(act, el, familyCtx())) return;
    if (window.CrmFamilyGroups && window.CrmFamilyGroups.handle(act, el, familyGroupsCtx())) return;
    if (act === 'retry-today') { pullLiveToday(); return; }
    if (act === 'retry-events') { pullLiveEvents(); return; }
    if (act === 'retry-sessions') { ui.liveSessionsError = ''; ui.holdScroll = true; pullLiveSessions(); render(); return; }
    if (act === 'retry-payments') { ui.pmLoaded[el.getAttribute('data-id')] = false; ui.pmError = {}; ui.holdScroll = true; render(); return; }
    if (act === 'retry-incidents') { ui.incidentsLoaded[el.getAttribute('data-id')] = false; ui.incidentsError = {}; ui.holdScroll = true; render(); return; }
    if (act === 'retry-profile') { ui.memberDeskError = ''; ui.notesError = ''; ui.holdScroll = true; loadMemberDesk(findPerson(ui.drawer)); loadMemberNotes(findPerson(ui.drawer)); loadBlackBeltCard(findPerson(ui.drawer)); render(); return; }
    if (act === 'retry-cancel') { ui.cancelProfileLoaded[ui.drawer] = ''; ui.holdScroll = true; render(); return; }
    if (act === 'retry-billing') { pullBillingSummary(); render(); return; }
    if (act === 'retry-cardlinks') { ui.cardLinksLoaded[ui.drawer] = false; ui.cardLinksError[ui.drawer] = false; ui.holdScroll = true; render(); return; }
    if (act === 'home-class') { ui.homeClass = el.getAttribute('data-id') || ''; ui.holdScroll = true; render(); return; }
    if (act === 'home-earlier') { ui.homeEarlier = !ui.homeEarlier; ui.holdScroll = true; render(); return; }
    if (act === 'home-canceled') { ui.homeCanceled = !ui.homeCanceled; ui.holdScroll = true; render(); return; }
    if (act === 'sched-hide-canceled') { setHideCanceled(ui.view === 'week' ? 'week' : 'day', !hideCanceled(ui.view === 'week' ? 'week' : 'day')); ui.holdScroll = true; render(); return; }
    if (act === 'home-events-fold') { foldEvents(!eventsFolded()); ui.holdScroll = true; render(); return; }
    if (act === 'retry-home-rosters') { ui.homeRosters = {}; ui.holdScroll = true; render(); return; }
    if (act === 'retry-roster') { ui.holdScroll = true; pullSessionRoster(ui.classOpen); render(); return; }
    if (act === 'retry-members') { ui.holdScroll = true; pullLiveMembers(); render(); return; }
    if (act === 'retry-private-lessons') { ui.holdScroll = true; pullPrivateLessons(); render(); return; }
    if (act === 'new-menu') { ui.newMenuOpen = !ui.newMenuOpen; render(); return; }
    if ((act === 'open-enroll' || act === 'add-lead') && liveDesk()) {
      ui.newMenuOpen = false;
      render();
      openEnrollment('', act === 'add-lead' ? 'trial' : '');
      return;
    }
    if (act === 'open-giftcards' && liveDesk()) return;
    if (act === 'open-enroll') { ui.newMenuOpen = false; if (window.CrmEnroll) window.CrmEnroll.openDesk({ school: schoolId() }); render(); return; }
    if (act === 'open-giftcards') { ui.newMenuOpen = false; if (window.CrmGiftCards) { if (window.CrmGiftCards.configure) window.CrmGiftCards.configure({ api: uiLib.api, live: uiLib.dataMode() === 'live' && !!uiLib.token() }); window.CrmGiftCards.openDesk(); } render(); return; }
    if (act === 'toast-off') { ui.toast = null; render(); return; }
    if (uiLib.handleAuthAct(act, function (tone, text) {
      if (tone === 'ok') { ui.actorName = ''; ui.actorFirstName = ''; clearParties(); }
      if (tone === 'ok' && (act === 'auth-code' || act === 'auth-token' || act === 'auth-firebase' || act === 'auth-firebase-user' || act === 'sign-out')) pullLive();
      toast(tone, text);
    })) return;
    if (act === 'data-mode') {
      uiLib.setDataMode(el.getAttribute('data-mode'));
      ui.signOpen = false;
      pullLive();
      render();
      return;
    }
    if (act === 'sign-open') { ui.signOpen = true; render(); return; }
    if (act === 'google-sign-in') {
      if (!window.CrmGoogleSignIn) return;
      window.CrmGoogleSignIn.start(function (kind, message) {
        if (kind === 'token') {
          uiLib.setDataMode('live');
          uiLib.applyFirebaseIdToken(message, function (tone, text) {
            toast(tone, text);
            if (tone === 'ok') pullLive();
            render();
          });
          return;
        }
        toast(kind === 'bad' ? 'bad' : 'ok', message);
      });
      return;
    }
    if (act === 'staff-pick') {
      ui.staffFocus = el.getAttribute('data-id') || '';
      ui.staffDraftId = '';
      ui.holdScroll = true;
      render();
      return;
    }
    if (act === 'staff-add') {
      ui.staffFocus = 'new';
      ui.staffDraftId = '';
      ui.holdScroll = true;
      render();
      return;
    }
    if (act === 'staff-save' || act === 'staff-active') {
      saveStaffAccess(act === 'staff-active');
      return;
    }
    if (act === 'event-jump') {
      ui.tab = 'events';
      ui.partyScreen = '';
      openEventEditor(el.getAttribute('data-id'), true);
      ui.eventFocus = ui.eventEditor && ui.eventEditor !== 'new' ? ui.eventEditor : '';
      ui.rosterAdd = '';
      if (ui.eventFocus) {
        var liveRow = catalogEvents().filter(function (item) { return item.id === ui.eventFocus; })[0];
        if (liveRow && rosterUsesLiveApi(liveRow)) setRosterLoadState(ui.eventFocus, 'loading', '');
      }
      render();
      if (ui.eventFocus) loadLiveEventRoster(ui.eventFocus);
      return;
    }
    if (act === 'event-close') {
      if (!mayLeaveEvent()) return;
      closeEvent();
      ui.holdScroll = true;
      render();
      return;
    }
    if (act === 'roster-mode') { ui.rosterAdd = el.getAttribute('data-mode') || ''; ui.rosterFind = null; ui.holdScroll = true; render(); return; }
    if (act === 'roster-pick') { rosterFind(el.getAttribute('data-event')).pick = { id: el.getAttribute('data-id'), name: el.getAttribute('data-name'), about: el.getAttribute('data-about') || '' }; ui.holdScroll = true; render(); return; }
    if (act === 'roster-unpick') { rosterFind(el.getAttribute('data-event')).pick = null; ui.holdScroll = true; render(); return; }
    if (act === 'people-everywhere') { ui.peopleWide = ui.query.trim(); ui.holdScroll = true; render(); return; }
    if (act === 'people-again') { searchAgain('people'); ui.holdScroll = true; render(); return; }
    if (act === 'aud-everywhere') { captureMsgDraft(); ui.audWide = (ui.audQuery || '').trim(); ui.holdScroll = true; render(); return; }
    if (act === 'aud-again') { captureMsgDraft(); searchAgain('compose'); ui.holdScroll = true; render(); return; }
    if (act === 'roster-everywhere') { rosterFind(el.getAttribute('data-event')).all = true; pullRosterFind(); return; }
    if (act === 'roster-find') { pullRosterFind(); return; }
    if (act === 'roster-register') { ui.holdScroll = true; registerAttendee(el.getAttribute('data-event'), el.getAttribute('data-kind')); return; }
    if (act === 'roster-cancel') { ui.holdScroll = true; cancelAttendee(el.getAttribute('data-event'), el.getAttribute('data-rid')); return; }
    if (act === 'roster-move') { ui.holdScroll = true; openMove(el.getAttribute('data-event'), el.getAttribute('data-rid')); return; }
    if (act === 'roster-move-close') { ui.holdScroll = true; closeMove(); render(); return; }
    if (act === 'roster-move-confirm') { ui.holdScroll = true; confirmMove(el.getAttribute('data-event'), el.getAttribute('data-rid')); return; }
    if (act === 'roster-reload') { ui.holdScroll = true; loadLiveEventRoster(el.getAttribute('data-event')); return; }
    if (act === 'copy-event-link') {
      var link = el.getAttribute('data-url') || '';
      var note = el.getAttribute('data-note');
      var copied = function () { toast('ok', 'Link copied.' + (note ? ' ' + note : '')); };
      var notCopied = function () { toast('bad', 'This browser did not copy it. The link is ' + link); };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(link).then(copied, notCopied);
      else notCopied();
      return;
    }
    if (act === 'today-view') {
      var nextView = el.getAttribute('data-view');
      ui.todayView = nextView === 'tasks' ? 'tasks' : 'desk';
      go(ui.todayView === 'tasks' ? '#tasks' : '#today');
      render();
      return;
    }
    if (act === 'school-pick') {
      applyScope(el.getAttribute('data-id') || 'all', false);
      return;
    }
    if (act === 'metrics-open') {
      ui.tab = 'people';
      ui.peopleView = 'metrics';
      var chosen = el.getAttribute('data-school');
      if (chosen) applyScope(chosen, false);
      go('#metrics');
      return;
    }
    if (act === 'metrics-ask' || act === 'metrics-ask-go') {
      var asked = act === 'metrics-ask' ? (el.getAttribute('data-q') || '') : ((document.getElementById('metrics-q') || {}).value || ui.askText);
      askGrowth(asked);
      return;
    }
    if (act === 'metrics-csv') {
      var metricsLib = growthApi();
      if (!metricsLib) return;
      downloadCsv(metricsLib.metricsCsv(metricsScope(), ui.growthMonth, growthCells()), 'metrics-' + ui.growthMonth + '.csv');
      toast('ok', 'Metrics CSV downloaded.');
      return;
    }
    // HQ surfaces — intercept navigation to our views so we can refresh live data.
    if (act === 'people-view') {
      var pv = el.getAttribute('data-view') || 'members';
      if (pv === 'legacy' || pv === 'pipeline' || pv === 'ads' || pv === 'social' || pv === 'audience' || pv === 'reviews' || (pv === 'settings' && canOpenSettings())) {
        ui.tab = 'people';
        ui.moreOpen = false;
        ui.peopleView = pv;
        ui.hqDetail = '';
        if (pv === 'pipeline') {
          go(stageHash(ui.pipelineBucket));
          pullPipeline();
        }
        else if (pv === 'ads') pullAds();
        else if (pv === 'social') pullSocial();
        else if (pv === 'legacy') {
          go('#legacy');
        }
        else if (pv === 'settings') {
          if (settingsDesk()) settingsDesk().open(ui); else pullAdmin();
          go('#settings');
        }
        else if (pv === 'audience') {
          openMessagesHub('compose');
          return;
        }
        render();
        return;
      }
    }
    if (act === 'admin-tab') {
      var nextTab = el.getAttribute('data-tab') || 'staff';
      ui.adminTab = nextTab;
      var settingsHash = '#settings';
      Object.keys(SETTINGS_HASH).forEach(function (hash) {
        if (SETTINGS_HASH[hash] === nextTab) settingsHash = hash;
      });
      go(settingsHash);
      render();
      return;
    }
    if (act === 'admin-school') {
      var nextSchool = el.getAttribute('data-id') || 'waunakee';
      if (window.CrmGymdeskSettings && window.CrmGymdeskSettings.bookingSettings(nextSchool)) {
        ui.adminSchool = nextSchool;
        ui.holdScroll = true;
        render();
      }
      return;
    }
    if (act === 'gd-toggle' || act === 'gd-email') {
      var policyLib = window.CrmGymdeskSettings;
      var policySchool = ui.adminSchool || 'waunakee';
      var policy = policyLib ? policyState(policySchool) : null;
      if (!policyLib || !policy) return;
      var policyKey = el.getAttribute('data-key') || '';
      var policyScope = el.getAttribute('data-scope') || '';
      var policyApply = {
        membership: function () { return policyLib.applyMembership(policy.membership, { type: 'toggle', key: policyKey, scope: policyScope }); },
        attendance: function () { return policyLib.applyAttendance(policy.attendance, { type: 'toggle', key: policyKey }); },
        billing: function () { return policyLib.applyBilling(policy.billing, { type: 'toggle', key: policyKey }); },
        leads: function () { return policyLib.applyLeads(policy.leads, { type: 'toggle', key: policyKey }); },
        shop: function () { return policyLib.applyShop(policy.shop, { type: 'toggle', key: policyKey }); },
        email: function () { return policyLib.applyEmail(policy.email, { type: 'toggle', key: policyKey }); },
      };
      var policyName = policyApply[ui.adminTab] ? ui.adminTab : 'bookings';
      var applied = policyApply[policyName]
        ? policyApply[policyName]()
        : policyLib.applyBooking(policy.booking, { type: 'toggle', key: policyKey });
      if (applied.locked) {
        toast('ok', applied.note || 'That row stays off while charges are off.');
        return;
      }
      var draftName = policyName === 'bookings' ? 'booking' : policyName;
      policy[draftName] = applied.draft;
      ui.holdScroll = true;
      render();
      return;
    }
    if (act === 'gd-save') {
      toast('ok', 'Writes are off. Nothing was saved, sent, or charged.');
      return;
    }
    if (act === 'admin-catalog') {
      toast('ok', 'Plan pricing lives in the Plan catalog (GET/POST /v1/plan-catalog). This console links there rather than duplicating pricing.');
      return;
    }
    if (act === 'hq-goto') {
      var target = el.getAttribute('data-target') || '';
      if (target === 'proshop' && window.CrmFloorDesk) {
        ui.tab = 'floor';
        ui.moreOpen = false;
        if (window.CrmFloorDesk.openHash) window.CrmFloorDesk.openHash('#proshop');
      }
      render();
      return;
    }
    if (act === 'hq-detail') {
      var key = el.getAttribute('data-key') || '';
      ui.hqDetail = ui.hqDetail === key ? '' : key;
      ui.holdScroll = true;
      render();
      return;
    }
    if (act === 'hq-detail-close') { ui.hqDetail = ''; render(); return; }
    if (act === 'member-stage') {
      openMemberStage(el.getAttribute('data-stage') || 'members');
      return;
    }
    if (act === 'pipe-bucket') {
      ui.pipelineBucket = el.getAttribute('data-bucket') || 'leads';
      ui.pipelineLive = null;
      go(stageHash(ui.pipelineBucket));
      pullPipeline();
      render();
      return;
    }
    if (act === 'pipe-source') {
      ui.pipelineSource = el.getAttribute('data-source') || '';
      ui.pipelineLive = null;
      pullPipeline();
      render();
      return;
    }
    if (act === 'ads-settings-save') {
      if (uiLib.dataMode() !== 'live' || !uiLib.token()) {
        toast('ok', 'Sample only. Settings are not saved.');
        return;
      }
      var val = function (id) { return ((document.getElementById(id) || {}).value || '').trim(); };
      uiLib.api('/v1/ads/settings', {
        method: 'PUT',
        body: {
          locationId: val('ads-school') || 'waunakee',
          metaPixelId: val('ads-pixel'),
          metaPageId: val('ads-page'),
          googleCustomerId: val('ads-customer'),
          googleLeadActionId: val('ads-lead-action'),
          googleTrialActionId: val('ads-trial-action'),
          googleEnrollActionId: val('ads-enroll-action'),
          enrollValueCents: val('ads-value'),
        },
      }).then(function (res) {
        if (res.ok && res.body && res.body.persisted) toast('ok', 'Ad settings saved.');
        else if (res.ok && res.body && res.body.disabled) toast('ok', 'Settings editing is gated off. Nothing was saved.');
        else toast('err', 'Settings were not saved.');
      });
      return;
    }
    if (act === 'pipe-transition') {
      pipeTransition(el.getAttribute('data-tx'), el.getAttribute('data-id'));
      return;
    }
    if (act === 'social-tab') { ui.socialTab = el.getAttribute('data-tab') || 'upload'; render(); return; }
    if (act === 'social-brand') { ui.socialBrand = el.getAttribute('data-brand') || 'LVLUP'; render(); return; }
    if (act === 'social-filter') { ui.socialFilter = el.getAttribute('data-id') || 'all'; render(); return; }
    if (act === 'social-upload') { socialUpload(); return; }
    if (act === 'social-send') { socialSend(el.getAttribute('data-id')); return; }
    if (act === 'social-approve') { socialApprove(el.getAttribute('data-id'), el.getAttribute('data-decision')); return; }
    if (act === 'aud-resolve') {
      ui.audProgram = (document.getElementById('aud-program') || {}).value || ui.audProgram;
      ui.audRank = (document.getElementById('aud-rank') || {}).value || ui.audRank;
      ui.audAgeMin = (document.getElementById('aud-agemin') || {}).value || '';
      ui.audAgeMax = (document.getElementById('aud-agemax') || {}).value || '';
      audResolve();
      return;
    }
    if (act === 'aud-channel') { captureMsgDraft(); ui.audChannel = el.getAttribute('data-channel') === 'sms' ? 'sms' : 'email'; render(); return; }
    if (act === 'compose-open') { openQuickCompose(); return; }
    if (act === 'compose-close') { closeQuickCompose(); return; }
    if (act === 'compose-member') {
      var memberId = el.getAttribute('data-id');
      var member = findPerson(memberId);
      var memberName = member ? (((member.first || member.firstName || '') + ' ' + (member.last || member.lastName || '')).trim() || memberId) : el.getAttribute('data-name') || memberId;
      openQuickCompose({
        channel: el.getAttribute('data-channel') === 'email' ? 'email' : 'sms',
        replace: true,
        recipients: [{ memberId: memberId, name: memberName }],
      });
      return;
    }
    if (act === 'compose-class') {
      var classRow = classById(el.getAttribute('data-id'));
      var classPeople = classRow ? classRecipientRows(classRow) : [];
      if (liveDesk() && !classPeople.length) {
        toast('bad', ui.liveSessionRoster ? 'No members are booked in this class.' : 'The class list has not loaded yet. Try again in a moment.');
        return;
      }
      openQuickCompose({
        channel: el.getAttribute('data-channel') === 'email' ? 'email' : 'sms',
        replace: true,
        recipients: classPeople,
      });
      if (liveDesk() && ui.liveSessionRoster.some(function (row) { return row.status !== 'waitlist' && !row.memberId; })) toast('ok', 'Trial students are not on this message. Reach them from Trials.');
      return;
    }
    if (act === 'compose-template') {
      captureMsgDraft();
      var picked = previewRows('templates').filter(function (row) { return row.id === el.getAttribute('data-id'); })[0];
      if (picked) ui.msgBody = picked.body;
      ui.holdScroll = true;
      render();
      return;
    }
    if (act === 'compose-insert-tag') {
      insertComposeToken(el.getAttribute('data-token') || '{first}', el.getAttribute('data-body') || 'msg-body');
      return;
    }
    if (act === 'compose-link-open') {
      captureMsgDraft();
      ui.composeLinkOpen = true;
      ui.holdScroll = true;
      render();
      return;
    }
    if (act === 'compose-link-close') {
      ui.composeLinkOpen = false;
      ui.holdScroll = true;
      render();
      return;
    }
    if (act === 'compose-link-school') {
      ui.composeLinkSchool = el.getAttribute('data-id') || 'all';
      ui.holdScroll = true;
      render();
      return;
    }
    if (act === 'compose-insert-link') {
      var channel = (ui.audChannel === 'email' || (document.getElementById('msg-subject'))) ? (ui.audChannel === 'sms' ? 'sms' : 'email') : 'sms';
      if (document.getElementById('review-message') && !document.getElementById('msg-body')) channel = (ui.reviewChannel === 'sms') ? 'sms' : 'email';
      if (document.getElementById('staff-draft') && !document.getElementById('msg-body')) channel = 'sms';
      if (document.getElementById('em-body')) channel = document.getElementById('em-subject') ? 'email' : 'sms';
      var linkText = window.CrmMessageMerge
        ? window.CrmMessageMerge.insertLinkText({ name: el.getAttribute('data-name') || 'Sign up', url: el.getAttribute('data-url') || '' }, channel)
        : (el.getAttribute('data-url') || '');
      ui.composeLinkOpen = false;
      insertComposeToken(linkText, 'msg-body');
      return;
    }
    if (act === 'compose-merge') {
      insertComposeToken('{first}', 'msg-body');
      return;
    }
    if (act === 'aud-school') { captureMsgDraft(); ui.audSchool = el.getAttribute('data-id') || 'all'; ui.audPreview = null; ui.holdScroll = true; render(); return; }
    if (act === 'aud-program') { captureMsgDraft(); ui.audProgram = el.getAttribute('data-id') || 'all'; ui.audPreview = null; ui.holdScroll = true; render(); return; }
    if (act === 'aud-rank') { captureMsgDraft(); ui.audRank = el.getAttribute('data-id') || 'all'; ui.audPreview = null; ui.holdScroll = true; render(); return; }
    if (act === 'aud-age') {
      captureMsgDraft();
      var agePick = el.getAttribute('data-id') || 'all';
      if (agePick === 'all') { ui.audAgeMin = ''; ui.audAgeMax = ''; }
      else {
        var ageBits = agePick.split('-');
        ui.audAgeMin = ageBits[0] || '';
        ui.audAgeMax = ageBits[1] || '';
      }
      ui.audPreview = null;
      ui.holdScroll = true;
      render();
      return;
    }
    if (act === 'roster-bulk') { rosterBulk(el.getAttribute('data-action')); return; }
    if (act === 'aud-basket') { audBasketToggle(el.getAttribute('data-id'), el.getAttribute('data-name'), el.getAttribute('data-tag')); return; }
    if (act === 'aud-basket-clear') { ui.basket = []; ui.audPreview = null; ui.reviewPreview = null; newMessage(); render(); return; }
    if (act === 'msg-send') { messageSend(); return; }
    if (act === 'msg-typed-on' || act === 'msg-typed-off') {
      captureMsgDraft();
      ui.msgTyped = act === 'msg-typed-on' && typedAllowed() ? { value: '', school: '' } : null;
      ui.msgReview = null;
      ui.holdScroll = true;
      render();
      if (ui.msgTyped) { var typedBox = document.getElementById('msg-typed'); if (typedBox && typedBox.focus) typedBox.focus(); }
      return;
    }
    if (act === 'msg-send-confirm') { confirmLiveMessage(); return; }
    if (act === 'msg-to' || act === 'msg-to-list') {
      var openReview = currentReview();
      if (!openReview || openReview.busy) return;
      if (act === 'msg-to-list') { openReview.listOpen = !openReview.listOpen; return; }
      window.CrmMessageSend.toggle(openReview.plan, el.getAttribute('data-id'), el.getAttribute('data-to'));
      captureMsgDraft();
      ui.holdScroll = true;
      render();
      return;
    }
    if (act === 'msg-only-clear') { captureMsgDraft(); ui.msgOnly = null; ui.holdScroll = true; render(); return; }
    if (window.CrmFamilyRequests && window.CrmFamilyRequests.joinHandle(act, el, {
      ui: ui, api: uiLib.api, render: render, toast: toast, requests: familyCtx(),
      pack: function (id) { return (ui.memberDesk || {})[id]; },
      reload: function (id) { loadMemberDesk(findPerson(id)); pullLiveMembers(); },
    })) return;
    if (window.CrmMemberInfo && window.CrmMemberInfo.handle(act, el, {
      ui: ui, api: uiLib.api, render: render, toast: toast,
      pack: function (id) { return (ui.memberDesk || {})[id]; },
      message: function (id, to) {
        var student = findPerson(id);
        openQuickCompose({
          channel: to.address.indexOf('@') > 0 ? 'email' : 'sms', replace: true,
          recipients: [{ memberId: id, name: (student.first + ' ' + student.last).trim() }],
          only: { memberId: id, address: to.address, name: to.name },
        });
      },
    })) return;
    if (center() && center().handle(act, el, centerCtx())) return;
    if (settingsDesk() && settingsDesk().handle(act, el, settingsCtx())) return;
    if (window.CrmTools && window.CrmTools.handle({ api: uiLib.api }, act, el)) return;
    if (membershipsDesk() && membershipsDesk().handle(act, el, settingsCtx())) return;
    if (act === 'msg-send-cancel') { captureMsgDraft(); ui.msgReview = null; ui.holdScroll = true; render(); return; }
    if (act === 'thread-open') { openThread(el.getAttribute('data-id')); return; }
    if (act === 'thread-close') { ui.thread = null; ui.draft = ''; pullThreads(); render(); return; }
    if (act === 'threads-retry') { ui.liveThreadsError = ''; ui.liveThreads = null; pullThreads(); render(); return; }
    if (act === 'reply-channel') {
      var replyBox = document.getElementById('staff-draft');
      if (replyBox) ui.draft = replyBox.value;
      ui.replyChannel = el.getAttribute('data-channel') === 'email' ? 'email' : 'sms';
      ui.holdScroll = true;
      render();
      return;
    }
    if (act === 'aud-add-matched') {
      var matched = (ui.audPreview && ui.audPreview._matched) || [];
      var have = {}; ui.basket.forEach(function (b) { have[b.memberId] = true; });
      var added = 0;
      matched.forEach(function (s) { if (!have[s.memberId]) { ui.basket.push({ memberId: s.memberId, name: s.name }); added += 1; } });
      toast('ok', added ? (added + ' added to recipients.') : 'Those are already recipients.');
      render();
      return;
    }
    // --- Financials → Payroll (record / calc / export only; never pays) ---
    if (act === 'money-view') {
      var mvPick = el.getAttribute('data-view');
      ui.moneyView = (mvPick === 'doing' || mvPick === 'run' || (mvPick === 'payroll' && pageReady('money', 'payroll')) || mvPick === 'transactions' || mvPick === 'tax') ? mvPick : 'billing';
      if (window.CrmBillingRun) window.CrmBillingRun.reload();
      if (window.CrmSplitUnpaid) window.CrmSplitUnpaid.reload();
      render();
      return;
    }
    if (act === 'tx-filter') {
      ui.txFrom = (document.getElementById('tx-from') || {}).value || '';
      ui.txTo = (document.getElementById('tx-to') || {}).value || '';
      ui.txCat = (document.getElementById('tx-cat') || {}).value || 'all';
      ui.txMethod = (document.getElementById('tx-method') || {}).value || 'all';
      if (ui.txFrom && ui.txTo && ui.txTo < ui.txFrom) { toast('bad', 'The end date is before the start date.'); return; }
      render();
      return;
    }
    if (act === 'tx-clear') {
      ui.txFrom = ''; ui.txTo = ''; ui.txCat = 'all'; ui.txMethod = 'all';
      render();
      return;
    }
    if (act === 'tx-quick') {
      var q = el.getAttribute('data-range') || '';
      if (q === 'nov') { ui.txFrom = '2026-11-01'; ui.txTo = '2026-11-30'; }
      else if (q === 'all') { ui.txFrom = ''; ui.txTo = ''; }
      ui.txCat = ui.txCat || 'all';
      render();
      return;
    }
    if (act === 'pay-rate-save') {
      toast('ok', 'Rate saved in this preview. PAYROLL_ENABLED is off, so nothing was written — and payroll never pays anyone.');
      return;
    }
    if (act === 'pay-run') {
      ui.payFrom = (document.getElementById('pay-from') || {}).value || ui.payFrom;
      ui.payTo = (document.getElementById('pay-to') || {}).value || ui.payTo;
      if (ui.payFrom && ui.payTo && ui.payTo < ui.payFrom) { toast('bad', 'The end date is before the start date.'); return; }
      ui.payRun = payComputeRun();
      render();
      return;
    }
    if (act === 'pay-csv') {
      if (!ui.payRun) return;
      downloadCsv(payrollCsv(ui.payRun), 'payroll-' + (ui.payRun.from || 'period') + '-to-' + (ui.payRun.to || 'period') + '.csv');
      toast('ok', 'Payroll CSV downloaded. It is a record only — no one was paid.');
      return;
    }
    // --- Incidents (member record; INCIDENTS_ENABLED off ⇒ preview) ---
    if (act === 'inc-log-open') { ui.incidentForm = true; ui.holdScroll = true; render(); return; }
    if (act === 'inc-cancel') { incidentDone(ui.drawer); ui.holdScroll = true; render(); return; }
    if (act === 'inc-save') { saveIncident(); return; }
    if (act === 'inc-open') {
      var incId = el.getAttribute('data-id') || '';
      ui.incidentOpen = ui.incidentOpen === incId ? '' : incId;
      ui.holdScroll = true;
      render();
      return;
    }
    if (act === 'inc-status') { setIncidentStatus(el.getAttribute('data-id'), el.getAttribute('data-status')); return; }
    if (act === 'inc-note') { saveIncidentNote(el.getAttribute('data-id')); return; }
    if (act === 'cardlink-create') { ui.holdScroll = true; createCardLink(findPerson(el.getAttribute('data-id'))); return; }
    if (act === 'cardlink-copy') { copyCardLink(el.getAttribute('data-url')); return; }
    if (act === 'cardlink-copy-active') { ui.holdScroll = true; copyActiveCardLink(findPerson(el.getAttribute('data-id'))); return; }
    if (act === 'cardlink-send') { ui.holdScroll = true; sendCardLink(findPerson(el.getAttribute('data-id')), el.getAttribute('data-channel')); return; }
    if (act === 'geo-toggle') {
      var gs = el.getAttribute('data-school');
      ui.geoHidden = ui.geoHidden || {};
      ui.geoHidden[gs] = !ui.geoHidden[gs];
      ui.holdScroll = true; render(); return;
    }
    if (act === 'pm-add') { ui.holdScroll = true; addCardOnFile(findPerson(el.getAttribute('data-id'))); return; }
    if (act === 'pm-kind') { if (ui.pmSheet) { ui.pmSheet.kind = el.getAttribute('data-kind') === 'bank' ? 'bank' : 'card'; ui.pmSheet.error = ''; } ui.holdScroll = true; render(); return; }
    if (act === 'pm-sheet-close') { ui.pmSheet = null; ui.holdScroll = true; render(); return; }
    if (act === 'pm-sheet-save') { savePaymentMethodSheet(); return; }
    if (window.CrmWallet && window.CrmWallet.click(act, el, walletCtx())) return;
    if (window.CrmViewAs && window.CrmViewAs.handle(act, el, moneyCtx())) return;
    if (act === 'plan-save') { ui.holdScroll = true; savePaymentPlan(); return; }
    if (act === 'mp-method') {
      var tenderForm = mpForm(el.getAttribute('data-key'));
      tenderForm.method = el.getAttribute('data-method') === 'check' ? 'check' : 'cash';
      tenderForm.dupes = null;
      tenderForm.status = null;
      mpRender();
      return;
    }
    if (act === 'mp-record') { recordManualPayment(el.getAttribute('data-key'), false); return; }
    if (act === 'mp-confirm') { recordManualPayment(el.getAttribute('data-key'), true); return; }
    if (act === 'mp-cancel') { mpForm(el.getAttribute('data-key')).dupes = null; mpSay(el.getAttribute('data-key'), 'ok', 'Nothing was recorded.'); return; }
    if (act === 'mp-walkin-open') { ui.newMenuOpen = false; ui.mpWalkinOpen = true; mpForm(MP_WALKIN).status = null; mpRender(); return; }
    if (act === 'mp-walkin-close') { ui.mpWalkinOpen = false; mpRender(); return; }
    if (act === 'cc-issue') { ui.holdScroll = true; issueCardCampaign(); return; }
    if (act === 'gd-sample') { ui.gdImportText = GD_IMPORT_SAMPLE; ui.gdImportPreview = null; ui.gdImportError = ''; ui.holdScroll = true; render(); return; }
    if (act === 'gd-preview') { ui.holdScroll = true; gdImportPreviewRun(); return; }
    if (act === 'gd-preview-classes') { ui.holdScroll = true; gdClassPreviewRun(); return; }
    if (act === 'gd-preview-history') { ui.holdScroll = true; gdHistoryPreviewRun(); return; }
    if (act === 'ct-add') { ui.holdScroll = true; addContentItem(); return; }
    if (act === 'bt-open') { ui.btSheet = false; ui.btSheetModel = null; ui.btPromote = false; ui.btPromoteModel = null; openBtEvent(el.getAttribute('data-id')); return; }
    if (act === 'bt-back') { ui.btOpen = null; ui.btSheet = false; ui.btSheetModel = null; ui.btPromote = false; ui.btPromoteModel = null; render(); return; }
    if (act === 'bt-sheet') { ui.holdScroll = true; openJudgeSheet(); return; }
    if (act === 'bt-promote-open') { ui.holdScroll = true; openPromoteTesters(); return; }
    if (act === 'pt-back' || act === 'pt-confirm' || act === 'pt-undo' || act === 'pt-double') { ui.holdScroll = true; onPromoteTap(el, act); return; }
    if (act === 'bt-create') { ui.holdScroll = true; createBtEvent(); return; }
    if (act === 'bt-undo') { ui.holdScroll = true; btPatch(el.getAttribute('data-id'), { promoted: false }); return; }
    if (act === 'bt-promote') { ui.holdScroll = true; btPatch(el.getAttribute('data-id'), { promoted: true }); return; }
    if (act === 'js-back') { ui.btSheet = false; ui.holdScroll = true; render(); return; }
    if (act.indexOf('js-') === 0) { ui.holdScroll = true; onJudgeTap(el, act); return; }
    if (act === 'sn-save') { ui.holdScroll = true; saveMiloConfig(); return; }
    if (act === 'sn-test-run') { ui.holdScroll = true; runMiloTest(); return; }
    // --- Reviews (HQ; REVIEW_REQUESTS_ENABLED + delivery off ⇒ preview) ---
    if (act === 'reviews-tab') { ui.reviewsTab = el.getAttribute('data-tab') || 'compose'; render(); return; }
    if (act === 'review-channel') { ui.reviewChannel = el.getAttribute('data-channel') || 'email'; ui.reviewPreview = null; render(); return; }
    if (act === 'review-resolve') { resolveReviewPreview(); return; }
    if (act === 'review-link-save') {
      toast('ok', 'Review link saved in this practice studio. It was not published.');
      return;
    }
    if (act === 'milestone-toggle') {
      var mKey = el.getAttribute('data-key') || '';
      var parts = mKey.split('|');
      var cur = reviewMilestoneState(parts[0], parts[1]);
      ui.milestoneDraft[mKey] = { enabled: !cur.enabled, delayHours: cur.delayHours, channel: cur.channel };
      ui.holdScroll = true;
      render();
      return;
    }
    if (act === 'cmd-open') { openFind(); return; }
    if (act === 'cmd-close') { ui.cmdOpen = false; render(); return; }
    if (act === 'cmd-checkin') { checkInPerson(el.getAttribute('data-id'), false); return; }
    if (act === 'cmd-again') { ui.holdScroll = true; searchAgain('find'); render(); focusFind(); return; }
    if (act === 'cmd-go') {
      var cmdKind = el.getAttribute('data-kind') || 'page';
      if (cmdKind === 'more') { showAllFound(); return; }
      if (cmdKind === 'lead') { goLead(el.getAttribute('data-id') || ''); return; }
      if (cmdKind === 'member') { goMember(el.getAttribute('data-id') || ''); return; }
      if (cmdKind === 'clock') { goClock(); return; }
      if (cmdKind === 'staffsched') { goStaffSchedule(); return; }
      if (cmdKind === 'gnkid') { goFound(el.getAttribute('data-id')); return; }
      goPage({
        tab: el.getAttribute('data-tab') || 'today',
        hash: el.getAttribute('data-hash') || '',
        pos: el.getAttribute('data-pos') || '',
        floor: el.getAttribute('data-floor') || '',
        money: el.getAttribute('data-money') || '',
        settings: el.getAttribute('data-settings') === '1',
      });
      return;
    }
    // Live, a member's charge is rung up in the register, where their real saved methods are.
    var chargeFor = act === 'profile-charge' && uiLib.dataMode() === 'live' && window.CrmPosDesk
      ? findPerson(el.getAttribute('data-id') || ui.profileId) : null;
    if (chargeFor) sideFor(chargeFor.school);
    if (chargeFor) window.CrmPosDesk.startCharge(chargeFor.id, chargeFor.school);
    // One payment that is owed: the next tuition bill on a profile, or a spot on an event's roster.
    var take = act === 'take-bill' ? billToTake(el.getAttribute('data-id')) : act === 'roster-pay' ? spotToTake(el) : null;
    if (act === 'roster-pay' && take && !mayLeaveEvent()) return;
    if (take) sideFor(take.locationId);
    if (take) window.CrmPosDesk.startDue(take);
    if (act === 'roster-pay' && take) closeEvent(); // The register is drawn behind an open event too.
    if (act === 'open-pos' || chargeFor || take) {
      ui.tab = 'pos';
      ui.drawer = ''; // The register is drawn behind an open profile.
      ui.waiverScreen = '';
      ui.moreOpen = false;
      ui.partyScreen = '';
      var posTab = el.getAttribute('data-pos-tab') || 'register';
      if (window.CrmPosDesk) window.CrmPosDesk.openTab(posTab);
      var posHash = posTab === 'inventory' ? '#inventory' : (posTab === 'fulfillment' ? '#fulfillment' : '#pos');
      go(posHash);
      render();
      return;
    }
    if (el.getAttribute('data-nl') && window.CrmNewsletterStudio) {
      window.CrmNewsletterStudio.handle({ live: true, api: uiLib.api, render: render, toast: toast, schools: previewSchools() }, el);
      return;
    }
    if (window.CrmPosDesk && window.CrmPosDesk.handle(act, el, posCtx())) return;
    if (window.CrmFloorDesk && window.CrmFloorDesk.handle(act, el, floorCtx())) return;
    if (window.CrmFailedDesk && window.CrmFailedDesk.handle(act, el, moneyCtx())) return;
    if (window.CrmPaymentChecks && window.CrmPaymentChecks.handle(act, el, floorCtx())) return;
    if (act === 'tx-refund-close' && gnFiles().length && window.CrmGnBooking) window.CrmGnBooking.refundClosed();
    if (window.CrmTransactions && window.CrmTransactions.handle(act, el, moneyCtx())) return;
    if (window.CrmEventCancel && window.CrmEventCancel.handle(act, el, eventCancelCtx())) return;
    if (window.CrmSplitPay && (window.CrmSplitPay.handle(act, el, moneyCtx()) || window.CrmSplitUnpaid.handle(act, el, moneyCtx()))) return;
    if (window.CrmPlanDesk && window.CrmPlanDesk.handle(act, el, moneyCtx())) return;
    if (window.CrmUpgradeDesk && window.CrmUpgradeDesk.handle(act, el, moneyCtx())) return;
    if (window.CrmOwnerNumbers && window.CrmOwnerNumbers.handle(act, el, moneyCtx())) return;
    if (window.CrmBillingRun && window.CrmBillingRun.handle(act, el, moneyCtx())) return;
    if (window.CrmFamilyHolds && window.CrmFamilyHolds.handle(act, el, moneyCtx(), ui.drawer)) return;
    if (window.CrmUpcomingPayment && window.CrmUpcomingPayment.handle(act, el, moneyCtx(), (ui.memberDesk || {})[ui.drawer])) return;
    if (window.CrmPlanChange && window.CrmPlanChange.handle(act, el, planChangeCtx(), ui.drawer, (ui.memberDesk || {})[ui.drawer])) return;
    if (window.CrmRefundDesk && window.CrmRefundDesk.handle(act, el, { esc: esc, money: uiLib.money, toast: toast, render: render })) return;
    if (window.CrmScheduler && window.CrmScheduler.handle(act, el, schedCtx())) return;
    if (window.CrmHousehold && window.CrmHousehold.handle(act, el, studioCtx())) return;
    if (window.CrmGrowth && window.CrmGrowth.handle(act, el, studioCtx())) return;
    if (window.CrmStudio && window.CrmStudio.handle(act, el, studioCtx())) return;
    if (act === 'photo-filter') { ui.photoFilter = el.getAttribute('data-id') || 'pending'; render(); return; }
    if (act === 'photo-mod') { moderatePhoto(el.getAttribute('data-id'), el.getAttribute('data-photo-act')); return; }
    if (act === 'party-open') { ui.partyScreen = el.getAttribute('data-id') || 'list'; ui.partyLeads = ''; ui.tab = 'today'; render(); return; }
    if (act === 'party-back' || act === 'party-list') {
      ui.partyScreen = 'list'; ui.partyLeads = ''; ui.tab = 'today';
      if (partyDesk()) openPartyBoard();
      render();
      return;
    }
    if (act === 'party-close') { ui.partyScreen = ''; ui.partyLeads = ''; render(); return; }
    if (act === 'party-leads') { ui.partyLeads = ui.partyLeads === el.getAttribute('data-id') ? '' : (el.getAttribute('data-id') || ''); render(); return; }
    if (act === 'party-print') { window.print(); return; }
    if (act === 'party-copy') {
      var partyText = el.getAttribute('data-url') || '';
      var partyTarget = el.getAttribute('data-target');
      if (partyTarget) {
        var partyNode = document.getElementById(partyTarget);
        partyText = partyNode ? partyNode.value : partyText;
      }
      var partyCopied = function () { toast('ok', 'Copied.'); };
      if (navigator.clipboard && navigator.clipboard.writeText && partyText) navigator.clipboard.writeText(partyText).then(partyCopied, partyCopied);
      else partyCopied();
      return;
    }
    if (act === 'tab') {
      ui.partyScreen = '';
      ui.gnOpen = '';
      ui.tab = el.getAttribute('data-tab');
      ui.waiverScreen = '';
      ui.moreOpen = false;
      ui.cmdOpen = false;
      ui.drawer = '';
      ui.profileScreen = '';
      ui.quickId = '';
      ui.toast = null;
      var tabHash = {
        today: '#today', radar: '#radar', referrals: '#referrals', 'family-requests': '#family-requests', 'family-groups': '#families-to-group', people: '#members', schedule: '#schedule', events: '#events',
        'private-lessons': '#private-lessons',
        shift: '#shift', floor: '#floor', pos: '#pos', money: '#billing', inbox: '#messages',
        waivers: '#waivers', pulse: '#pulse', memberships: '#memberships', prices: '#prices', badges: '#badges', lifelinks: '#lifelinks',
        afterschool: '#afterschool', camps: '#camps', nights: '#nights', academy: '#academy',
        'my-schedule': '#my-schedule', 'time-off': '#time-off', 'staff-schedule': '#staff-schedule', hours: '#hours', staff: '#staff',
      };
      if (ui.tab === 'memberships' && membershipsDesk()) membershipsDesk().open(ui);
      if (ui.tab === 'people' && ui.peopleView === 'pipeline') ui.peopleView = 'members';
      if (ui.tab === 'people' && ui.peopleView === 'metrics') tabHash.people = '#metrics';
      if (ui.tab === 'inbox') {
        ui.inboxView = center() ? 'history' : 'compose';
        if (center()) { tabHash.inbox = '#messages-history'; if (ui.center) { ui.center.open = null; ui.center.thread = null; } pullInbox(); }
      }
      if (tabHash[ui.tab]) {
        go(tabHash[ui.tab]);
      }
      if (ui.tab === 'pulse' && window.CrmPulse) window.CrmPulse.openHash('#pulse');
      if (ui.tab === 'radar' && window.CrmRetentionRadar) window.CrmRetentionRadar.pull(radarCtx());
      if (ui.tab === 'family-requests' && window.CrmFamilyRequests) window.CrmFamilyRequests.pull(familyCtx());
      if (ui.tab === 'family-groups' && window.CrmFamilyGroups) window.CrmFamilyGroups.pull(familyGroupsCtx(), true);
      if (ui.tab === 'referrals' && window.CrmReferrals) window.CrmReferrals.pull(true);
      if (ui.tab === 'private-lessons') pullPrivateLessons();
      if (ui.tab === 'schedule') {
        var next = upcomingHere()[0];
        if (next) ui.day = next.date;
      }
      render();
      return;
    }
    if (act === 'school') { applyScope(el.getAttribute('data-id') || 'all', false); return; }
    if (act === 'growth-open') {
      ui.tab = 'people';
      ui.peopleView = 'metrics';
      var opened = el.getAttribute('data-school');
      go('#metrics');
      if (opened) applyScope(opened, false);
      else render();
      return;
    }
    if (act === 'growth-view') { ui.growthView = el.getAttribute('data-view') || 'pulse'; render(); return; }
    if (act === 'growth-month') { ui.growthMonth = el.getAttribute('data-month') || ui.growthMonth; render(); return; }
    if (act === 'growth-scope') {
      var nextScope = el.getAttribute('data-scope') || 'all';
      if (nextScope === 'lvlup' || nextScope === 'goninja') {
        ui.growthScope = nextScope;
        render();
        return;
      }
      if (nextScope !== 'all') ui.spendSchool = nextScope;
      applyScope(nextScope, false);
      return;
    }
    if (act === 'spend-school') {
      var spendId = el.getAttribute('data-id') || ui.spendSchool;
      ui.spendSchool = spendId;
      applyScope(spendId, false);
      return;
    }
    if (act === 'spend-save') { saveSpend(); return; }
    if (act === 'ask-chip') { askGrowth(el.getAttribute('data-q') || ''); return; }
    if (act === 'ask-go') {
      var box = document.getElementById('ask-q');
      askGrowth(box ? box.value : ui.askText);
      return;
    }
    if (act === 'attrition-csv' || act === 'cac-csv') {
      var growthLib = growthApi();
      if (!growthLib) return;
      var csv = act === 'attrition-csv'
        ? growthLib.attritionCsv(ui.growthScope, ui.growthMonth, growthCells())
        : growthLib.cacCsv(ui.growthScope, ui.growthMonth, growthCells());
      downloadCsv(csv, (act === 'attrition-csv' ? 'attrition-' : 'cac-') + ui.growthMonth + '.csv');
      toast('ok', act === 'attrition-csv' ? 'Attrition CSV downloaded.' : 'CAC CSV downloaded.');
      return;
    }
    if (act === 'checkin') {
      checkInPerson(el.getAttribute('data-id'), el.getAttribute('data-force') === '1');
      return;
    }
    if (act === 'fulfill') { advance(el.getAttribute('data-id')); return; }
    if (!liveDesk() && window.CrmProfile && window.CrmProfile.handle(act, el, Object.assign({ findPerson: findPerson, today: store.today }, studioCtx()))) return;
    if (window.CrmSampleRoster && window.CrmSampleRoster.handle(act, el, ui)) {
      if (act === 'roster-clear') ui.holdScroll = true;
      var familyPending = ui.familyWrite;
      ui.familyWrite = null;
      if (familyPending && window.CrmSampleRoster.familyRequest && uiLib.dataMode() === 'live' && uiLib.token()) {
        var familyReq = window.CrmSampleRoster.familyRequest(familyPending);
        if (familyReq) {
          uiLib.api(familyReq.path, { method: 'POST', body: familyReq.body }).then(function (res) {
            if (res.offline) toast('bad', 'The sandbox API is offline. The family change stayed in this preview.');
            else if (!res.ok) toast('bad', (res.body && res.body.error && res.body.error.message) || 'The family was not updated.');
            else if (res.body && res.body.persisted) toast('ok', 'Family updated in the studio database. Nothing was charged.');
            else toast('ok', 'Family change checked. The studio database was not updated.');
          });
        }
      }
      render();
      return;
    }
    if (act === 'filter') { ui.filter = el.getAttribute('data-id'); render(); return; }
    if (act === 'lead-page') {
      var dir = Number(el.getAttribute('data-dir') || 0);
      ui.leadOffset = Math.max(0, (ui.leadOffset || 0) + dir * 50);
      pullLiveLeads();
      return;
    }
    if (act === 'close') { if (ui.leadOpen && !ui.drawer) { closeLead(); ui.holdScroll = true; render(); return; } if (!mayLeaveMember()) return; closeMember(); ui.holdScroll = true; render(); return; }
    if (act === 'life-plans') { ui.transferDraft = readTransfer(); pullTransferPlans(ui.transferDraft.locationId, el.getAttribute('data-old') === '1'); ui.holdScroll = true; render(); return; }
    if (act === 'life-open') { ui.transferDraft = null; ui.transferPlans = null; ui.lifeForm = el.getAttribute('data-form') || ''; ui.holdScroll = true; render(); return; }
    if (act === 'life-cancel') { ui.lifeForm = ''; ui.holdScroll = true; render(); return; }
    if (act === 'life-submit') { lifecycleSubmit(el.getAttribute('data-kind') || ''); return; }
    if (act === 'hold-save' || act === 'hold-edit') { lifecycleSubmit('freeze'); return; }
    if (act === 'hold-resume') { lifecycleSubmit('resume'); return; }
    if (act === 'hold-cancel-scheduled') {
      var cancelWho = findPerson(ui.drawer);
      if (cancelWho) cancelWho.membershipHold = null;
      toast('ok', 'Scheduled hold cancelled in this preview. Nothing was charged.');
      ui.lifeForm = '';
      render();
      return;
    }
    if (act === 'cancel-decide') { decideCancel(el.getAttribute('data-id'), el.getAttribute('data-decision')); return; }
    if (act === 'cancel-withdraw') { withdrawCancelRequest(el.getAttribute('data-id')); return; }
    if (act === 'pay-edit') { ui.editPay = true; render(); return; }
    if (act === 'pay-save') { savePay(); return; }
    if (act === 'pay-undo') { delete store.paymentPreview[ui.drawer]; ui.editPay = false; save(); toast('ok', 'Draft restored. Nothing was charged.'); return; }
    if (act === 'note-edit-cancel') { noteDone(ui.noteEditId); ui.noteEditId = ''; ui.holdScroll = true; render(); return; }
    if (act === 'note-edit') { ui.noteEditId = el.getAttribute('data-id') || ''; ui.holdScroll = true; render(); return; }
    if (act === 'note-add' || act === 'note-save' || act === 'note-pin' || act === 'note-delete') {
      var noteWho = findPerson(ui.drawer);
      if (!noteWho || !noteWho.id) return;
      var noteId = el.getAttribute('data-id') || '';
      var noteList = notesFor(noteWho) || [];
      var noteRow = noteList.filter(function (row) { return row.id === noteId; })[0];
      var liveNotes = noteWho.live && uiLib.token();
      if (act === 'note-add' || act === 'note-save') {
        var noteBox = document.getElementById(act === 'note-add' ? 'note-add-body' : 'note-edit-body');
        var noteText = noteBox ? (noteBox.value || '').trim() : '';
        if (!noteText) { toast('bad', 'Write a note first.'); return; }
        if (liveNotes) {
          // A second tap before the answer would save the same note twice.
          var saving = act === 'note-add' ? noteWho.id : noteId;
          var busyNotes = ui.noteBusy = ui.noteBusy || {};
          if (busyNotes[saving]) return;
          busyNotes[saving] = true;
          var answered = function () {
            delete busyNotes[saving];
            [].slice.call(document.querySelectorAll('[data-act="' + act + '"]')).forEach(function (button) { button.disabled = false; });
          };
          el.disabled = true;
          var payload = act === 'note-add' ? { body: noteText } : { id: noteId, body: noteText };
          var method = act === 'note-add' ? 'POST' : 'PATCH';
          uiLib.api('/v1/members/' + encodeURIComponent(noteWho.id) + '/notes', { method: method, body: payload }).then(function (res) {
            answered();
            if (res.offline) { toast('bad', 'The CRM did not answer. Nothing was saved.'); return; }
            if (!res.ok) {
              toast('bad', (res.body && res.body.error && res.body.error.message) || 'That note could not be saved.');
              return;
            }
            noteDone(act === 'note-add' ? noteWho.id : noteId, noteText);
            ui.noteEditId = '';
            toast('ok', act === 'note-add' ? 'Note added.' : 'Note saved.');
            loadMemberNotes(noteWho);
          }, function () { answered(); toast('bad', 'The CRM did not answer. Look if the note is there before you save it again.'); });
          return;
        }
        if (!ui.profileNotes[noteWho.id]) ui.profileNotes[noteWho.id] = [];
        if (act === 'note-add') {
          ui.profileNotes[noteWho.id].unshift({
            id: 'local-' + Date.now(),
            body: noteText,
            pinned: false,
            source: 'staff',
            authorLabel: 'Staff',
            authorName: '',
            originalNotedOn: null,
            createdAt: new Date().toISOString(),
          });
        } else if (noteRow) noteRow.body = noteText;
        noteDone(act === 'note-add' ? noteWho.id : noteId);
        ui.noteEditId = '';
        syncNoteBanner(noteWho);
        toast('ok', act === 'note-add' ? 'Note added in this preview.' : 'Note saved in this preview.');
        ui.holdScroll = true;
        render();
        return;
      }
      if (!noteRow && !liveNotes) return;
      if (act === 'note-pin') {
        var nextPin = !(noteRow && noteRow.pinned);
        if (nextPin && pinnedNoteCount(noteList, noteId) >= 3) {
          toast('bad', 'A profile can have at most 3 pinned notes.');
          return;
        }
        if (liveNotes) {
          uiLib.api('/v1/members/' + encodeURIComponent(noteWho.id) + '/notes', { method: 'PATCH', body: { id: noteId, pinned: nextPin } }).then(function (res) {
            if (res.offline) { toast('bad', 'The CRM did not answer. Nothing was saved.'); return; }
            if (!res.ok) {
              toast('bad', (res.body && res.body.error && res.body.error.message) || 'That note could not be pinned.');
              return;
            }
            toast('ok', nextPin ? 'Note pinned.' : 'Note unpinned.');
            loadMemberNotes(noteWho);
          });
          return;
        }
        noteRow.pinned = nextPin;
        noteRow.pinnedAt = nextPin ? new Date().toISOString() : null;
        syncNoteBanner(noteWho);
        toast('ok', nextPin ? 'Note pinned in this preview.' : 'Note unpinned in this preview.');
        ui.holdScroll = true;
        render();
        return;
      }
      if (liveNotes) {
        uiLib.api('/v1/members/' + encodeURIComponent(noteWho.id) + '/notes', { method: 'PATCH', body: { id: noteId, deleted: true } }).then(function (res) {
          if (res.offline) { toast('bad', 'The CRM did not answer. Nothing was saved.'); return; }
          if (!res.ok) {
            toast('bad', (res.body && res.body.error && res.body.error.message) || 'That note could not be removed.');
            return;
          }
          if (ui.noteEditId === noteId) ui.noteEditId = '';
          toast('ok', 'Note removed.');
          loadMemberNotes(noteWho);
        });
        return;
      }
      ui.profileNotes[noteWho.id] = noteList.filter(function (row) { return row.id !== noteId; });
      if (ui.noteEditId === noteId) ui.noteEditId = '';
      syncNoteBanner(noteWho);
      toast('ok', 'Note removed in this preview.');
      ui.holdScroll = true;
      render();
      return;
    }
    if (act === 'open' || act === 'open-member') { openMember(el.getAttribute('data-id'), el); return; }
    if (window.CrmFirstClass && window.CrmFirstClass.handle(act, el, firstCtx())) return;
    if (window.CrmWebAsks && window.CrmWebAsks.handle(act, el, webCtx())) return;
    if (window.CrmMemberAutomations && window.CrmMemberAutomations.handleTask(act, el, firstCtx())) return;
    if (window.CrmClassBook && window.CrmClassBook.handle(act, el, classBookCtx())) return;
    if (ui.drawer && window.CrmMemberTop) {
      var topWho = findPerson(ui.drawer);
      var topDesk = (ui.memberDesk && ui.memberDesk[ui.drawer]) || null;
      if (window.CrmMemberTop.handle(act, el, memberTopCtx(), memberTopWho(topWho, topDesk), topDesk)) return;
    }
    if (window.CrmPipeStep && window.CrmPipeStep.handle(act, el, {
      ui: ui, api: uiLib.api, render: render, toast: toast,
      reload: function (id) {
        // The profile reads its cancellation again too.
        if (ui.cancelProfileLoaded) ui.cancelProfileLoaded[id] = '';
        if (ui.cancelByMembership) delete ui.cancelByMembership[id];
        if (ui.drawer === id) loadMemberDesk(findPerson(id));
        pullPipeline();
        pullLiveMembers();
      },
    })) return;
    if (act === 'retry-pipeline') { ui.pipelineError = ''; ui.holdScroll = true; pullPipeline(); render(); return; }
    if (act === 'retry-leads') { ui.liveLeadsError = ''; ui.liveLeads = null; ui.holdScroll = true; pullLiveLeads(); render(); return; }
    if (act === 'retry-ads') { ui.adsError = ''; ui.holdScroll = true; pullAds(); render(); return; }
    if (act === 'retry-map') { ui.geoError = ''; ui.geoLoaded = false; ui.holdScroll = true; render(); return; }
    if (act === 'retry-funnel') { ui.funnelError = ''; ui.funnelLoaded = false; ui.holdScroll = true; render(); return; }
    if (act === 'retry-testing') { ui.btError = ''; ui.btLoaded = false; ui.holdScroll = true; render(); return; }
    if (act === 'book-next') {
      var who = findPerson(ui.drawer);
      var blocks = (who.registrationBlocks) || [];
      var reasonBox = document.getElementById('book-override-reason');
      var reason = reasonBox ? (reasonBox.value || '').trim() : '';
      if (blocks.length && reason.length < 8) {
        toast('bad', 'Add a reason to book this member.');
        return;
      }
      store.bookings.push({ classId: el.getAttribute('data-id'), personId: who.id, status: 'booked' });
      save();
      if (uiLib.dataMode() === 'live' && uiLib.token()) {
        uiLib.api('/v1/sessions/' + encodeURIComponent(el.getAttribute('data-id')) + '/bookings', {
          method: 'POST',
          body: { memberId: who.id, overrideReason: reason },
        }).then(function (res) {
          if (res.offline) toast('bad', 'Booked on this device. The sandbox API is offline.');
          else if (!res.ok) toast('bad', (res.body && res.body.error && res.body.error.message) || 'That booking was not accepted.');
          else toast('ok', 'Booked on the sandbox. Nothing was charged.');
        });
        return;
      }
      toast('ok', blocks.length ? 'Booked with a staff reason. Nothing was charged.' : 'Booked. ' + who.first + ' is in that class.');
      return;
    }
    if (act === 'view') { ui.view = el.getAttribute('data-view'); render(); return; }
    if (act === 'sched-pane') { ui.schedPane = el.getAttribute('data-pane') === 'events' ? 'events' : 'classes'; render(); return; }
    if (act === 'pick-day') { ui.day = el.getAttribute('data-date'); ui.view = 'day'; ui.schedPane = 'classes'; render(); return; }
    if (act === 'duplicate') { duplicate(el.getAttribute('data-id')); return; }
    if (act === 'pl-new') { ui.tab = 'private-lessons'; openPrivateLessonEditor('new'); render(); return; }
    if (act === 'pl-edit') { ui.tab = 'private-lessons'; openPrivateLessonEditor(el.getAttribute('data-id')); render(); return; }
    if (act === 'pl-cancel') { ui.privateLessonEditor = ''; render(); return; }
    if (act === 'pl-filter') { ui.privateLessonFilter = el.getAttribute('data-filter') || 'all'; render(); return; }
    if (act === 'pl-save') { savePrivateLessonInstructor(); return; }
    if (act === 'pl-way') { readPrivateLessonForm(); render(); return; }
    if (act === 'pl-alerts-switch') { switchLessonAlerts(); return; }
    if (act === 'event-new') { ui.tab = 'events'; ui.eventFocus = ''; openEventEditor('new'); return; }
    if (act === 'event-edit') { ui.tab = 'events'; openEventEditor(el.getAttribute('data-id')); return; }
    if (act === 'event-cancel') { ui.eventEditor = ''; ui.eventFocus = ''; render(); return; }
    if (act === 'event-filter') { ui.eventFilter = el.getAttribute('data-filter') || 'all'; render(); return; }
    if (act === 'event-cal-prev') { shiftEventMonth(-1); render(); return; }
    if (act === 'event-cal-next') { shiftEventMonth(1); render(); return; }
    if (act === 'event-save' || act === 'add-event') { saveEvent(); return; }
    if (act === 'bb-sort' || act === 'bb-filter') {
      if (act === 'bb-sort') ui.bbSort = el.getAttribute('data-sort') || 'points-desc';
      else ui.bbFilter = el.getAttribute('data-filter') || 'all';
      ui.tab = 'people';
      ui.peopleView = 'members';
      render();
      var list = document.getElementById('black-belt-list');
      if (list && list.scrollIntoView) list.scrollIntoView({ block: 'start' });
      return;
    }
    if (act === 'bb-midterm-add') { addBlackBeltMidterm(el.getAttribute('data-id')); return; }
    if (act === 'bb-midterm-edit') { editBlackBeltMidterm(el.getAttribute('data-id'), el.getAttribute('data-midterm')); return; }
    if (act === 'bb-midterm-remove') { removeBlackBeltMidterm(el.getAttribute('data-id'), el.getAttribute('data-midterm')); return; }
    if (act === 'bb-tour-add') { addBlackBeltTournament(el.getAttribute('data-id')); return; }
    if (act === 'bb-tour-remove') { removeBlackBeltTournament(el.getAttribute('data-id'), el.getAttribute('data-tour')); return; }
    if (act === 'bb-checklist-save') { saveBlackBeltChecklist(el.getAttribute('data-id')); return; }
    if (tournamentDesk() && tournamentDesk().handle(act, el, eventLiveCtx())) return;
    if (liveEventsOn() && window.CrmEventsLive.handle(act, el, eventLiveCtx())) return;
    if (act === 'event-delete') { deleteEvent(el.getAttribute('data-id')); return; }
    if (act === 'event-price-free') { fillFreePrices(); return; }
    if (act === 'event-tier-add') { syncTiersFromDom(); ui.eventTiers = (ui.eventTiers || []).concat([{ name: '', price: '', cap: '', memberOnly: false }]); render(); return; }
    if (act === 'event-tier-remove') { syncTiersFromDom(); ui.eventTiers.splice(Number(el.getAttribute('data-i')) || 0, 1); render(); return; }
    if (act === 'template') {
      var template = previewRows('templates').filter(function (row) { return row.id === el.getAttribute('data-id'); })[0];
      ui.draft = template ? template.body : '';
      render();
      return;
    }
    if (act === 'reply') {
      if (liveDesk()) { sendLiveReply(); return; }
      var text = (document.getElementById('staff-draft').value || '').trim();
      if (!text) { toast('bad', 'Write a reply first.'); return; }
      if (window.CrmMessageMerge) {
        var replyPerson = composeSamplePerson();
        var renderedReply = window.CrmMessageMerge.renderStaffMessage(text, replyPerson);
        if (!renderedReply.ok) {
          toast('bad', window.CrmMessageMerge.missingWarning([{ id: replyPerson.id || 'sample', name: replyPerson.name || 'this family', missing: renderedReply.missing }]));
          return;
        }
        text = renderedReply.text;
      }
      store.messages.push({ id: 'm' + Date.now(), author: 'studio', body: text, readByFamily: false, readByStaff: true });
      ui.draft = '';
      save();
      toast('ok', 'Reply saved in this preview. Delivery is off.');
      return;
    }
    if (act === 'email') {
      var code = el.getAttribute('data-code');
      var school = schoolId();
      store.emailToggles[school] = store.emailToggles[school] || {};
      store.emailToggles[school][code] = !emailOn(school, code);
      save();
      toast('ok', 'Saved for this preview. No email was sent.');
      return;
    }
    if (act === 'inbox-view') {
      var nextInbox = el.getAttribute('data-view') || 'family';
      ui.inboxView = (nextInbox === 'history' || nextInbox === 'system' || nextInbox === 'compose' || nextInbox === 'newsletters') ? nextInbox : 'family';
      pullInbox();
      var inboxHash = ui.inboxView === 'family' ? '#inbox' : (ui.inboxView === 'history' ? '#messages-history' : (ui.inboxView === 'system' ? '#messages-system' : (ui.inboxView === 'newsletters' ? '#newsletters' : '#messages')));
      go(inboxHash);
      render();
      return;
    }
    if (act === 'hist-channel') { ui.histChannel = el.getAttribute('data-val') || 'all'; render(); return; }
    if (act === 'connect') { ui.connect = true; render(); return; }
    if (act === 'connect-off') { uiLib.setDataMode('demo'); ui.connect = false; ui.liveMembers = null; toast('ok', 'Back on Demo. The sample studio stays on this device.'); return; }
    if (act === 'clock') { clockShift(); return; }
    if (act === 'break') { toggleBreak(); return; }
    if (act === 'payroll') { exportPayroll(); return; }
    if (act === 'task-sheet') { ui.taskSheet = el.getAttribute('data-sheet') || 'daily'; ui.onePhase = ui.taskSheet; render(); return; }
    if (act === 'task-toggle') { toggleTask(el.getAttribute('data-id')); return; }
    if (act === 'more') { ui.moreOpen = !ui.moreOpen; render(); return; }
    if (act === 'menu-group') {
      menuGroupToggle(el.getAttribute('data-group'));
      // The same heading keeps the cursor, and the menu stays where it was scrolled to.
      if (window.CrmSide && el.id) window.CrmSide.focusOn(el.id, true);
      ui.holdScroll = true;
      render();
      return;
    }
    if (act === 'rail-toggle') {
      if (isIpadPortrait()) ui.railExpanded = !ui.railExpanded;
      else if (isIpadLandscape()) ui.railCollapsed = !ui.railCollapsed;
      render();
      return;
    }
    if (act === 'lead-pick') {
      // Drawing the card again would close the list somebody just opened on it.
      if (/^(INPUT|SELECT|OPTION|TEXTAREA|LABEL)$/.test(event.target.tagName)) return;
      var pickedLead = el.getAttribute('data-id') || '';
      var pickedRow = el.getAttribute('data-kind') === 'lead' ? pipelineData(ui.pipelineBucket || 'leads').rows.filter(function (row) { return row.id === pickedLead; })[0] : null;
      if (pickedRow && leadDesk()) { openLead(pickedLead, { name: pickedRow.name, parent: pickedRow.guardianName, locationId: pickedRow.locationId }); return; }
      ui.leadPick = pickedLead;
      ui.holdScroll = true;
      render();
      return;
    }
    if (act === 'more-off') { ui.moreOpen = false; render(); return; }
    if (act === 'go-shift') {
      var jumpMin = el.getAttribute('data-min');
      var prodState = ensureProductivity();
      if (jumpMin && window.CrmProductivity) {
        var jumpPicked = window.CrmProductivity.clampMinutes(jumpMin);
        if (jumpPicked != null) {
          prodState.minutes = jumpPicked;
          prodState.minutesTouched = true;
          save();
        }
      }
      ui.tab = 'shift';
      ui.moreOpen = false;
      ui.drawer = '';
      go('#shift');
      render();
      if (el.getAttribute('data-focus') === 'time') {
        var timeCard = document.getElementById('have-time');
        if (timeCard && timeCard.scrollIntoView) timeCard.scrollIntoView({ block: 'start' });
      }
      return;
    }
    if (act === 'time-shift') {
      var shiftState = ensureProductivity();
      shiftState.minutesTouched = false;
      save();
      render();
      return;
    }
    if (act === 'class-open') {
      ui.classOpen = el.getAttribute('data-id') || '';
      ui.holdScroll = true;
      ui.liveSessionRoster = null;
      if (liveDesk() && ui.classOpen && uiLib.token()) pullSessionRoster(ui.classOpen);
      render();
      return;
    }
    if (act === 'missed-ask') { ui.missedAsk = el.getAttribute('data-id') || ''; ui.holdScroll = true; render(); return; }
    if (act === 'missed-cancel') { cancelMissed(el.getAttribute('data-id') || ''); return; }
    if (act === 'class-close') { ui.classOpen = ''; ui.liveSessionRoster = null; ui.holdScroll = true; render(); return; }
    if (act === 'log-cat') { ui.logCategory = el.getAttribute('data-id') || 'other'; render(); return; }
    if (act === 'log-min') { ui.logMinutes = Number(el.getAttribute('data-min')) || 15; render(); return; }
    if (act === 'log-save') { saveWorkLog(); return; }
    if (act === 'review-toggle') { ui.reviewLogs = !ui.reviewLogs; render(); return; }
    if (act === 'log-approve') { setLogStatus(el.getAttribute('data-id'), 'approved'); return; }
    if (act === 'log-reject') { setLogStatus(el.getAttribute('data-id'), 'rejected'); return; }
    if (act === 'log-edit') { ui.logEdit = el.getAttribute('data-id') || ''; ui.reviewLogs = true; render(); return; }
    if (act === 'log-adjust') { adjustLog(el.getAttribute('data-id'), Number(el.getAttribute('data-min'))); return; }
    if (act === 'log-follow-done') { closeFollowUp(el.getAttribute('data-id')); return; }
    if (act === 'time-pick') {
      var picked = window.CrmProductivity ? window.CrmProductivity.clampMinutes(el.getAttribute('data-min')) : null;
      if (picked == null) return;
      var pickedState = ensureProductivity();
      pickedState.minutes = picked;
      pickedState.minutesTouched = true;
      save();
      render();
      return;
    }
    if (act === 'time-custom') {
      var typed = (document.getElementById('time-custom') || {}).value;
      var customMin = window.CrmProductivity ? window.CrmProductivity.clampMinutes(typed) : null;
      if (customMin == null) { toast('bad', 'Enter 5 to 480 minutes.'); return; }
      var customState = ensureProductivity();
      customState.minutes = customMin;
      customState.minutesTouched = true;
      save();
      toast('ok', customMin + ' minutes. Here is a plan that fits.');
      return;
    }
    if (act === 'reset') { store = uiLib.reset(); if (window.CrmProfile) window.CrmProfile.reset(); ui.connect = false; ui.drawer = ''; ui.profileScreen = ''; toast('ok', 'Sample data is fresh.'); return; }
    if (act === 'qbo-entity') { ui.qboEntity = el.getAttribute('data-id'); ui.qboRemote = null; ui.qboLiveKey = ''; render(); return; }
    if (act === 'qbo-period') {
      ui.qboPeriod = el.getAttribute('data-id');
      ui.qboRemote = null;
      ui.qboLiveKey = '';
      if (ui.qboPeriod === 'custom' && !ui.qboFrom) {
        ui.qboFrom = store.today.slice(0, 8) + '01';
        ui.qboThrough = store.today;
      }
      render();
      return;
    }
    if (act === 'qbo-csv') { qboDownload('csv'); return; }
    if (act === 'qbo-journal') { qboDownload('journal'); return; }
    if (act === 'qbo-map') { ui.qboMap = true; ui.qboDraft = null; ui.qboMapError = ''; ui.drawer = ''; render(); return; }
    if (act === 'qbo-map-close') { ui.qboMap = false; ui.qboDraft = null; ui.qboMapError = ''; render(); return; }
    if (act === 'qbo-map-save') { saveQboMap(); return; }
    if (act === 'qbo-map-reset') {
      try { localStorage.removeItem('lvlupQboMapV1'); } catch (err) { /* ignore */ }
      ui.qboDraft = null;
      ui.qboMapError = '';
      ui.qboLiveKey = '';
      toast('ok', 'Suggested account names are back. Nothing was posted to QuickBooks.');
      return;
    }
  }

  function savePay() {
    var raw = Number(document.getElementById('pay-amt').value);
    if (!raw || raw < 0) { toast('bad', 'Enter a draft amount.'); return; }
    store.paymentPreview[ui.drawer] = Math.round(raw * 100);
    ui.editPay = false;
    save();
    toast('ok', 'Draft updated in this preview. Nothing was charged.');
  }

  function advance(id) {
    var order = store.orders.filter(function (row) { return row.id === id; })[0];
    if (!order) return;
    var next = rules.nextFulfillmentStatus(order.fulfillmentMethod, order.fulfillmentStatus);
    // Real orders are moved on Pro shop, Orders. This list is the sample desk only.
    if (!next || liveDesk() || order.live) return;
    if (next === 'shipped') {
      var box = document.getElementById('track-' + id);
      var tracking = box ? box.value.trim() : '';
      if (tracking) order.trackingNumber = tracking;
    }
    order.fulfillmentStatus = next;
    save();
    toast('ok', rules.orderStatusLabel(order, uiLib.names()));
  }

  function duplicate(id) {
    var monday = rules.mondayOf(ui.day);
    var all = rules.classesForWeek(monday).concat(store.duplicated || []);
    var cls = all.filter(function (row) { return row.id === id; })[0];
    if (!cls) return;
    store.duplicated.push({
      id: id + '-copy-' + Date.now(),
      date: rules.addDays(cls.date, 7),
      time: cls.time,
      title: cls.title,
      program: cls.program,
      belts: cls.belts,
      locationId: cls.locationId,
      dur: cls.dur,
      instructor: cls.instructor,
      capacity: cls.capacity,
      booked: 0,
    });
    save();
    toast('ok', 'Copied. The new class has no bookings.');
  }

  function liveBlackBelt() {
    return uiLib.dataMode() === 'live' && uiLib.token();
  }

  function refreshBlackBelt(id) {
    ui.bbCards = ui.bbCards || {};
    ui.bbLiveAt = 0;
    loadBlackBeltCard({ id: id });
  }

  function addBlackBeltMidterm(id) {
    if (!id || !window.CrmRankEvents) return;
    var date = (document.getElementById('bb-mt-date') || {}).value || '';
    var form = Number((document.getElementById('bb-mt-form') || {}).value);
    var weapons = Number((document.getElementById('bb-mt-weapons') || {}).value);
    var spar = Number((document.getElementById('bb-mt-spar') || {}).value);
    var note = ((document.getElementById('bb-mt-note') || {}).value || '').trim();
    if (!date) { toast('bad', 'Pick a midterm date.'); return; }
    if (form < 0 || form > 4 || weapons < 0 || weapons > 2 || spar < 0 || spar > 4) {
      toast('bad', 'Scores: Form 0–4, Weapons 0–2, Sparring 0–4.');
      return;
    }
    if (liveBlackBelt() && /^[0-9a-f-]{36}$/i.test(String(id))) {
      uiLib.api('/v1/members/' + encodeURIComponent(id) + '/black-belt/midterms', {
        method: 'POST',
        body: { testDate: date, formScore: form, weaponsScore: weapons, sparringScore: spar, notes: note },
      }).then(function (res) {
        if (!res || !res.ok) { toast('bad', (res && res.body && res.body.error && res.body.error.message) || 'Could not save that midterm.'); return; }
        toast('ok', 'Midterm saved. Total ' + (form + weapons + spar) + ' of 10.');
        refreshBlackBelt(id);
      });
      return;
    }
    var bag = blackBeltState(id);
    bag.midterms.push({ date: date, form: form, weapons: weapons, spar: spar });
    save();
    toast('ok', 'Midterm added in this preview. Total ' + (form + weapons + spar) + ' of 10.');
  }

  function editBlackBeltMidterm(id, midtermId) {
    if (!id || !midtermId || !liveBlackBelt()) return;
    var date = (document.getElementById('bb-mt-date') || {}).value || '';
    var form = Number((document.getElementById('bb-mt-form') || {}).value);
    var weapons = Number((document.getElementById('bb-mt-weapons') || {}).value);
    var spar = Number((document.getElementById('bb-mt-spar') || {}).value);
    var note = ((document.getElementById('bb-mt-note') || {}).value || '').trim();
    if (!date) { toast('bad', 'Pick a midterm date.'); return; }
    uiLib.api('/v1/members/' + encodeURIComponent(id) + '/black-belt/midterms/' + encodeURIComponent(midtermId), {
      method: 'PATCH',
      body: { testDate: date, formScore: form, weaponsScore: weapons, sparringScore: spar, notes: note },
    }).then(function (res) {
      if (!res || !res.ok) { toast('bad', (res && res.body && res.body.error && res.body.error.message) || 'Could not update that midterm.'); return; }
      toast('ok', 'Midterm updated.');
      refreshBlackBelt(id);
    });
  }

  function removeBlackBeltMidterm(id, midtermId) {
    if (!id || !midtermId || !liveBlackBelt()) return;
    uiLib.api('/v1/members/' + encodeURIComponent(id) + '/black-belt/midterms/' + encodeURIComponent(midtermId), {
      method: 'DELETE',
    }).then(function (res) {
      if (!res || !res.ok) { toast('bad', 'Could not remove that midterm.'); return; }
      toast('ok', 'Midterm removed from the active list.');
      refreshBlackBelt(id);
    });
  }

  function addBlackBeltTournament(id) {
    if (!id) return;
    var req = (document.getElementById('bb-tour-req') || {}).value || '';
    var division = (document.getElementById('bb-tour-div') || {}).value || '';
    var date = (document.getElementById('bb-tour-date') || {}).value || '';
    var name = ((document.getElementById('bb-tour-name') || {}).value || '').trim();
    var inSchool = !!(document.getElementById('bb-tour-school') || {}).checked;
    var champion = !!(document.getElementById('bb-tour-champ') || {}).checked;
    if (!date || !name) { toast('bad', 'Add the date and name.'); return; }
    if (liveBlackBelt() && /^[0-9a-f-]{36}$/i.test(String(id))) {
      uiLib.api('/v1/members/' + encodeURIComponent(id) + '/black-belt/tournaments', {
        method: 'POST',
        body: { eventDate: date, name: name, division: division, isChampion: champion, isInSchool: inSchool, req: req },
      }).then(function (res) {
        if (!res || !res.ok) { toast('bad', (res && res.body && res.body.error && res.body.error.message) || 'Could not save that tournament.'); return; }
        toast('ok', 'Tournament saved.');
        refreshBlackBelt(id);
      });
      return;
    }
    var bag = blackBeltState(id);
    bag.tournaments.push({ date: date, name: name, req: req, division: division });
    save();
    toast('ok', division === 'champion' ? 'Champion tournament added in this preview.' : 'Saved in this preview. Recreational does not count toward rank.');
  }

  function removeBlackBeltTournament(id, tournamentId) {
    if (!id || !tournamentId || !liveBlackBelt()) return;
    uiLib.api('/v1/members/' + encodeURIComponent(id) + '/black-belt/tournaments/' + encodeURIComponent(tournamentId), {
      method: 'DELETE',
    }).then(function (res) {
      if (!res || !res.ok) { toast('bad', 'Could not remove that tournament.'); return; }
      toast('ok', 'Tournament removed from the active list.');
      refreshBlackBelt(id);
    });
  }

  function saveBlackBeltChecklist(id) {
    if (!id) return;
    var stripes = {
      blue: !!(document.getElementById('bb-stripe-blue') || {}).checked,
      black: !!(document.getElementById('bb-stripe-black') || {}).checked,
      silver: !!(document.getElementById('bb-stripe-silver') || {}).checked,
      gold: !!(document.getElementById('bb-stripe-gold') || {}).checked,
    };
    var body = {
      classesDone: Number((document.getElementById('bb-classes') || {}).value) || 0,
      stripes: stripes,
      registered: !!(document.getElementById('bb-registered') || {}).checked,
      approved: !!(document.getElementById('bb-approved') || {}).checked,
      tag: ((document.getElementById('bb-tag') || {}).value || '').trim(),
      testDate: (document.getElementById('bb-test-date') || {}).value || '',
    };
    if (liveBlackBelt() && /^[0-9a-f-]{36}$/i.test(String(id))) {
      uiLib.api('/v1/members/' + encodeURIComponent(id) + '/black-belt', {
        method: 'PATCH',
        body: body,
      }).then(function (res) {
        if (!res || !res.ok) { toast('bad', (res && res.body && res.body.error && res.body.error.message) || 'Could not save the checklist.'); return; }
        toast('ok', 'Checklist saved.');
        refreshBlackBelt(id);
      });
      return;
    }
    var bag = blackBeltState(id);
    bag.classes = body.classesDone;
    bag.stripes = stripes;
    bag.registered = body.registered;
    save();
    toast('ok', 'Checklist saved in this preview.');
  }

  function readAttendance() {
    var map = Object.assign({}, ui.eventAttendance || {});
    document.querySelectorAll('[data-attend]').forEach(function (box) {
      var id = box.getAttribute('data-person');
      if (!id) return;
      map[id] = box.checked ? 'attended' : 'registered';
    });
    ui.eventAttendance = map;
    ui.eventTour = ui.eventTour || {};
    document.querySelectorAll('[data-tour-req]').forEach(function (box) {
      var id = box.getAttribute('data-person');
      if (!id) return;
      ui.eventTour[id] = ui.eventTour[id] || {};
      ui.eventTour[id].req = box.value;
    });
    document.querySelectorAll('[data-tour-div]').forEach(function (box) {
      var id = box.getAttribute('data-person');
      if (!id) return;
      ui.eventTour[id] = ui.eventTour[id] || {};
      ui.eventTour[id].division = box.value;
    });
    return map;
  }

  function syncEventDraft() {
    var nameEl = document.getElementById('event-name');
    if (nameEl) ui.eventName = nameEl.value;
    var dateEl = document.getElementById('event-date');
    if (dateEl && dateEl.value) ui.eventDate = dateEl.value;
    var timeEl = document.getElementById('event-time');
    if (timeEl && timeEl.value) ui.eventTime = timeEl.value;
    var locEl = document.getElementById('event-location');
    if (locEl && locEl.value) ui.eventLocation = locEl.value;
    var typeEl = document.getElementById('event-type');
    if (typeEl && typeEl.value) ui.eventType = typeEl.value;
    var rankEl = document.getElementById('event-rank-advancement');
    if (rankEl) ui.eventRankAdvancement = !!rankEl.checked;
    var tourneyEl = document.getElementById('event-tournament');
    if (tourneyEl) ui.eventTournament = !!tourneyEl.checked;
    readAttendance();
  }

  function saveEvent() {
    captureEventEditorDraft(); // Every message below redraws the form, so keep what was typed.
    var nameEl = document.getElementById('event-name');
    var dateEl = document.getElementById('event-date');
    var timeEl = document.getElementById('event-time');
    var typeEl = document.getElementById('event-type');
    var locEl = document.getElementById('event-location');
    var portalEl = document.getElementById('event-portal');
    var name = nameEl ? nameEl.value.trim() : '';
    var date = dateEl ? dateEl.value : '';
    if (!name || !date) { toast('bad', 'Add a name and a date.'); return; }
    var slugEl = document.getElementById('event-slug');
    var slug = slugEl ? slugEl.value.trim().toLowerCase() : '';
    if (slug && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
      toast('bad', 'Use lowercase letters, numbers, and hyphens in the link.');
      return;
    }
    var promoEl = document.getElementById('event-promo');
    var promo = promoEl ? promoEl.value.trim().toUpperCase() : '';
    if (promo && !/^[A-Z0-9]{2,16}$/.test(promo)) { toast('bad', 'Promo codes use letters and numbers.'); return; }
    var programs = [];
    document.querySelectorAll('[data-program]').forEach(function (box) {
      if (box.checked) programs.push(box.getAttribute('data-program'));
    });
    var endDate = (document.getElementById('event-end-date') || {}).value || date;
    if (endDate < date) { toast('bad', 'The end date is before the start date.'); return; }
    var photoUrl = ((document.getElementById('event-photo') || {}).value || '').trim();
    var endTime = (document.getElementById('event-end-time') || {}).value || '';
    var featured = !!((document.getElementById('event-featured') || {}).checked);
    var hidden = !!((document.getElementById('event-hidden') || {}).checked);
    var noBlockEl = document.getElementById('event-no-block');
    var allSchoolsEl = document.querySelector('input[name="event-all-schools"]:checked');
    var allSchools = !!(allSchoolsEl && allSchoolsEl.value === 'all');
    var rankAdvancement = !!((document.getElementById('event-rank-advancement') || {}).checked);
    var tournament = !!((document.getElementById('event-tournament') || {}).checked);
    var attendance = readAttendance();
    var spots = (document.getElementById('event-spots') || {}).value || 'precise';
    syncTiersFromDom();
    var tiers = tiersForSave();
    var locValue = locEl ? locEl.value : schoolId();
    var localLoc = locValue === 'all' ? '' : locValue;
    var prior = ui.eventEditor && ui.eventEditor !== 'new'
      ? catalogEvents().filter(function (item) { return item.id === ui.eventEditor; })[0]
      : null;
    var blurbEl = document.getElementById('event-blurb');
    var row = rules.decorateEvent({
      id: prior ? prior.id : ('ev-' + Date.now()),
      title: name,
      type: typeEl ? typeEl.value : ui.eventType,
      date: date,
      endDate: endDate,
      time: timeEl && timeEl.value ? timeEl.value : '18:00',
      locationId: localLoc,
      showInLvlupMemberPortal: !!(portalEl && portalEl.checked),
      blurb: blurbEl ? blurbEl.value.trim().slice(0, 240) : (prior ? prior.blurb : 'Added from the staff desk. Nothing was charged.'),
      capacity: Math.max(1, Math.min(200, Number((document.getElementById('event-capacity') || {}).value) || (prior ? prior.capacity : 16))),
      registered: prior ? prior.registered : 0,
      memberPriceCents: dollarsToCents((document.getElementById('event-member-price') || {}).value),
      nonMemberPriceCents: dollarsToCents((document.getElementById('event-guest-price') || {}).value),
      slug: slug,
      audience: (document.getElementById('event-audience') || {}).value === 'members' ? 'members' : 'public',
      eligiblePrograms: programs,
      waiverRequired: !!((document.getElementById('event-waiver') || {}).checked),
      registrationOpensOn: (document.getElementById('event-opens') || {}).value || date,
      registrationClosesOn: (document.getElementById('event-closes') || {}).value || date,
      promoCode: promo,
      waitlist: prior ? prior.waitlist : 0,
      photo: photoUrl || (prior ? prior.photo : ''),
    });
    // decorateEvent returns a fixed shape; carry the dashboard-form extras on the row.
    row.endTime = endTime;
    row.photoUrl = photoUrl;
    row.featured = featured;
    row.hiddenFromStudents = hidden;
    row.spotsDisplay = spots;
    row.locationAll = locValue === 'all';
    row.allSchools = allSchools || locValue === 'all';
    row.tiers = tiers;
    row.rankAdvancement = rankAdvancement;
    row.tournament = tournament;
    row.attendanceMap = attendance;
    if (liveEventsOn()) {
      window.CrmEventsLive.save({
        name: name, eventType: row.eventType, locationId: eventAdminLoc(row), startsOn: date, endsOn: endDate,
        startTime: (timeEl && timeEl.value) || null, endTime: endTime || null, description: blurbEl ? blurbEl.value.trim() : '',
        featured: featured, hiddenFromStudents: hidden, blocksLessons: noBlockEl ? !noBlockEl.checked : undefined, allSchools: row.allSchools === true, showInLvlupMemberPortal: row.showInLvlupMemberPortal,
        rankAdvancement: rankAdvancement, tournament: tournament, spotsDisplay: spots, photoUrl: photoUrl || null, audience: ui.eventAudience,
        capacity: Math.round(Number((document.getElementById('event-capacity') || {}).value)) || null,
        memberPriceCents: priceOrBlank((document.getElementById('event-member-price') || {}).value),
        nonMemberPriceCents: priceOrBlank((document.getElementById('event-guest-price') || {}).value),
        tiers: tiers,
      }, prior ? prior.id : '', eventLiveCtx());
      return;
    }
    if (window.CrmRankEvents) {
      var ledger = store.rankLedger || { ranks: [], tournaments: [] };
      var students = deskPeople().filter(function (person) {
        return person && person.role !== 'parent' && window.CrmRankEvents.canonicalForPerson(person);
      }).map(function (person) {
        var current = window.CrmRankEvents.personView(person, ledger);
        return {
          memberId: person.id,
          canonicalId: current.canonicalId,
          rankStartedOn: current.rankStartedOn,
          attendance: attendance[person.id] || 'registered',
          testingStatus: null,
          visits: [],
          blackBelt: blackBeltState(person.id),
          tournamentReq: (ui.eventTour && ui.eventTour[person.id] && ui.eventTour[person.id].req) || '',
          tournamentDivision: (ui.eventTour && ui.eventTour[person.id] && ui.eventTour[person.id].division) || '',
        };
      });
      var applied = window.CrmRankEvents.applyEvent({
        event: { id: row.id, date: row.date, rankAdvancement: rankAdvancement, tournament: tournament },
        students: students,
        prior: ledger,
      });
      store.rankLedger = { ranks: applied.ranks, tournaments: applied.tournaments };
      row.rankEventPreview = applied.results;
      (applied.results || []).forEach(function (item) {
        var credit = item.tournament && item.tournament.credit;
        if (!credit || !credit.matchedRequirement || credit.division !== 'champion') return;
        var bag = blackBeltState(item.memberId);
        bag.tournaments = bag.tournaments || [];
        if (bag.tournaments.some(function (logged) { return logged.eventId === credit.eventId; })) return;
        bag.tournaments.push({
          eventId: credit.eventId,
          date: credit.attendedOn,
          name: row.title,
          city: '',
          req: credit.matchedRequirement,
          division: 'champion',
        });
      });
    }
    var inCatalog = rules.studioEvents(store.today).some(function (item) { return item.id === row.id; });
    if (!prior) {
      store.extraEvents = store.extraEvents || [];
      store.extraEvents.push(row);
    } else if (!inCatalog) {
      store.extraEvents = (store.extraEvents || []).map(function (item) { return item.id === row.id ? row : item; });
    } else {
      store.eventEdits = store.eventEdits || {};
      store.eventEdits[row.id] = row;
    }
    var stay = !!ui.eventFocus;
    ui.portalTouched = false;
    if (stay) openEventEditor(row.id, true);
    else { ui.eventName = ''; ui.eventEditor = ''; ui.eventFocus = ''; }
    save();
    var listed = catalogEvents().filter(function (item) { return item.id === row.id; })[0];
    var shown = rules.isCrossBrandLvlupOffer(row);
    var moved = (row.rankEventPreview || []).filter(function (item) {
      return item && item.rank && item.rank.reason === 'advanced';
    }).length;
    var credits = (row.rankEventPreview || []).filter(function (item) {
      return item && item.tournament && item.tournament.reason === 'recorded';
    }).length;
    var rankNote = '';
    if (moved) rankNote = ' ' + moved + (moved === 1 ? ' student ranked up.' : ' students ranked up.');
    if (credits) rankNote += ' ' + credits + (credits === 1 ? ' tournament credit recorded.' : ' tournament credits recorded.');
    var note = slug && listed && listed.slug !== slug
      ? 'That link was taken. Saved as ' + listed.slug + '. Nothing was charged.'
      : (shown ? 'Saved. Shown to LVLUP members. Nothing was charged.' : 'Saved. Preview only. Nothing was written to the studio database.');
    note += rankNote;
    toast('ok', note);
  }

  function deleteEvent(id) {
    if (!id || id === 'new') { ui.eventEditor = ''; render(); return; }
    if (liveEventsOn()) { window.CrmEventsLive.remove(id, eventLiveCtx()); return; }
    store.extraEvents = (store.extraEvents || []).filter(function (item) { return item.id !== id; });
    if (store.eventEdits && store.eventEdits[id]) delete store.eventEdits[id];
    store.eventRemoved = store.eventRemoved || {};
    store.eventRemoved[id] = true;
    ui.eventEditor = '';
    ui.eventFocus = '';
    save();
    toast('ok', 'Event removed. Nothing was charged.');
  }

  function initialsOf() {
    var box = document.getElementById('desk-initials');
    var initials = ((box && box.value) || deskState().initials || '').trim().toUpperCase();
    if (!/^[A-Z]{1,4}$/.test(initials)) return '';
    deskState().initials = initials;
    return initials;
  }

  function postClock(action, punch) {
    var initials = initialsOf();
    if (!initials) { toast('bad', 'Add 1 to 4 initials first.'); return; }
    var at = new Date().toISOString();
    var next = localClock(punch, action, initials, at);
    if (!next) return;
    deskState().punch = next.punch;
    if (next.closed) deskState().history.unshift(next.closed);
    save();
    if (uiLib.dataMode() !== 'live' || !uiLib.token()) {
      toast('ok', next.message + (uiLib.dataMode() === 'live' ? ' Sign in to record it on the sandbox.' : ''));
      return;
    }
    uiLib.api('/v1/desk/clock', {
      method: 'POST',
      body: { action: action, locationId: schoolId(), initials: initials, at: at, punch: punch },
    }).then(function (res) {
      if (res.ok && res.body && res.body.punch) {
        deskState().punch = res.body.punch.outAt ? null : res.body.punch;
        save();
        toast('ok', next.message + ' Sandbox confirmed. Nothing was charged.');
      } else if (res.offline) toast('bad', next.message + ' The sandbox API is offline.');
      else toast('ok', next.message + ' Saved on this device. The sandbox did not store it.');
    });
  }

  function localClock(punch, action, initials, at) {
    if (action === 'in') {
      if (punch && !punch.outAt) { toast('bad', 'Clock out before starting another shift.'); return null; }
      return {
        punch: { locationId: schoolId(), initials: initials, inAt: at, outAt: null, onBreak: false, breakStartedAt: null, breakMinutes: 0 },
        message: 'Clocked in at ' + uiLib.school(schoolId()).name + '.',
      };
    }
    if (!punch || punch.outAt) { toast('bad', 'Clock in first.'); return null; }
    if (action === 'break_start') {
      if (punch.onBreak) { toast('bad', 'You are already on break.'); return null; }
      return { punch: Object.assign({}, punch, { onBreak: true, breakStartedAt: at }), message: 'Break started.' };
    }
    if (action === 'break_end') {
      if (!punch.onBreak) { toast('bad', 'You are not on break.'); return null; }
      var extra = Math.max(0, Math.round((Date.parse(at) - Date.parse(punch.breakStartedAt)) / 60000));
      return { punch: Object.assign({}, punch, { onBreak: false, breakStartedAt: null, breakMinutes: (punch.breakMinutes || 0) + extra }), message: 'Break ended.' };
    }
    var closed = Object.assign({}, punch, { outAt: at, onBreak: false });
    if (punch.onBreak && punch.breakStartedAt) {
      closed.breakMinutes = (punch.breakMinutes || 0) + Math.max(0, Math.round((Date.parse(at) - Date.parse(punch.breakStartedAt)) / 60000));
      closed.breakStartedAt = null;
    }
    closed.date = chicagoDate(punch.inAt);
    return { punch: null, closed: closed, message: 'Clocked out. Hours stay a preview.' };
  }

  function clockShift() {
    var punch = deskState().punch;
    postClock(punch && !punch.outAt ? 'out' : 'in', punch && !punch.outAt ? punch : null);
  }

  function toggleBreak() {
    var punch = deskState().punch;
    if (!punch || punch.outAt) { toast('bad', 'Clock in first.'); return; }
    postClock(punch.onBreak ? 'break_end' : 'break_start', punch);
  }

  function exportPayroll() {
    var rows = hoursInPeriod();
    if (!rows.length) { toast('bad', 'No finished shifts in this pay period yet.'); return; }
    function finish(csv, extra) {
      downloadCsv(csv);
      toast('ok', 'Payroll preview downloaded. QuickBooks was not updated.' + (extra || ''));
    }
    if (uiLib.dataMode() !== 'live' || !uiLib.token()) {
      finish(localPayrollCsv(rows), uiLib.dataMode() === 'live' ? ' Sign in to confirm it with the sandbox.' : '');
      return;
    }
    uiLib.api('/v1/desk/payroll/preview', {
      method: 'POST',
      body: {
        locationId: schoolId(),
        asOf: store.today,
        rows: rows.filter(function (row) { return row.locationId === schoolId(); }).map(function (row) {
          return { date: row.date || chicagoDate(row.inAt), initials: row.initials, locationId: row.locationId, inAt: row.inAt, outAt: row.outAt, breakMinutes: row.breakMinutes || 0 };
        }),
      },
    }).then(function (res) {
      if (res.ok && res.body && res.body.csv && res.body.charged === false && res.body.qbo === '0') finish(res.body.csv, ' Sandbox confirmed the dry run.');
      else if (res.offline) finish(localPayrollCsv(rows), ' The sandbox API is offline.');
      else finish(localPayrollCsv(rows), ' The sandbox did not build the file, so this copy stayed on the device.');
    });
  }

  function ensureProductivity() {
    var lib = window.CrmProductivity;
    if (!lib) return null;
    var state = store.productivity;
    var stale = !state || state.v !== 1 || !Array.isArray(state.awards) || !state.claims;
    var known = !stale && state.awards.some(function (row) { return lib.taskById(row.taskId); });
    if (stale || (state.awards.length && !known)) {
      var next = lib.freshState(store.today);
      if (state && state.staffId && lib.staffById(state.staffId)) next.staffId = state.staffId;
      if (state && state.minutesTouched && lib.clampMinutes(state.minutes) != null) {
        next.minutes = state.minutes;
        next.minutesTouched = true;
      }
      if (state && Array.isArray(state.logs)) next.logs = state.logs;
      store.productivity = next;
      save();
    } else {
      store.productivity.customTasks = store.productivity.customTasks || [];
      store.productivity.logs = store.productivity.logs || [];
      if (store.productivity.minutesTouched == null) store.productivity.minutesTouched = false;
      if (lib.clampMinutes(store.productivity.minutes) == null) store.productivity.minutes = 90;
    }
    return store.productivity;
  }

  function prodSchool() {
    var scope = store.schoolScope || 'all';
    if (scope !== 'all') return scope;
    var state = ensureProductivity();
    var person = state && window.CrmProductivity.staffById(state.staffId);
    return person ? person.school : schoolId();
  }

  // The productivity backend (GET /v1/desk/productivity) is a stateless design
  // preview: it returns the same task list + recommended plan this view computes
  // and stores nothing (persisted:false). In live mode we fetch it once to confirm
  // the server agrees and surface a live note; nothing here is written or charged.
  function loadProductivityLive() {
    if (uiLib.dataMode() !== 'live' || !uiLib.token() || ui.prodLiveLoaded) return;
    ui.prodLiveLoaded = true;
    var state = ensureProductivity();
    var role = (currentStaff() && currentStaff().role) || 'lead';
    var minutes = (state && state.minutes) || 20;
    var q = 'locationId=' + encodeURIComponent(prodSchool()) +
      '&role=' + encodeURIComponent(role) +
      '&minutes=' + encodeURIComponent(minutes) +
      '&asOf=' + encodeURIComponent(store.today);
    uiLib.api('/v1/desk/productivity?' + q).then(function (res) {
      if (res.ok && res.body && res.body.recommendation) {
        ui.prodLiveNote = res.body.enabled
          ? 'Live — matches the server task plan.'
          : 'Live — matches the server task plan. Scoring is gated off (PRODUCTIVITY_ENABLED=0); nothing is stored.';
        render();
      }
    });
  }

  function productivityLiveNote() {
    if (uiLib.dataMode() !== 'live') return '';
    loadProductivityLive();
    return ui.prodLiveNote ? uiLib.liveNote(ui.prodLiveNote) : '';
  }

  function productivityHtml(suggestion) {
    if (!window.CrmProductivity) return '';
    return productivityLiveNote() + window.CrmProductivity.panelHtml({
      esc: esc,
      state: ensureProductivity(),
      today: store.today,
      school: prodSchool(),
      schoolName: function (id) { return uiLib.school(id).name; },
      hint: suggestion ? suggestion.note : '',
      shiftMinutes: suggestion ? suggestion.minutes : 0,
    });
  }

  function taskRecord(id) {
    var lib = window.CrmProductivity;
    if (!lib) return null;
    var known = lib.taskById(id);
    if (known) return known;
    var state = ensureProductivity();
    var custom = state && (state.customTasks || []).filter(function (row) { return row.id === id; })[0];
    if (custom) return custom;
    var extra = deskState().extras.filter(function (row) { return row.id === id; })[0];
    return extra ? lib.extraTask(extra) : null;
  }

  function taskEstimate(id) {
    var task = taskRecord(id);
    return task && window.CrmProductivity ? window.CrmProductivity.estimateLabel(task) : '';
  }

  function taskCredit(id) {
    var lib = window.CrmProductivity;
    var state = ensureProductivity();
    var task = taskRecord(id);
    if (!lib || !state || !task) return '';
    var person = lib.staffById(state.staffId);
    if (!person) return '';
    var period = lib.periodKey(task, store.today);
    var award = (state.awards || []).filter(function (row) {
      return row.staffId === person.id && row.taskId === id && row.periodKey === period;
    })[0];
    if (award) return '+' + award.points + ' pts toward this week';
    var key = lib.claimKey(person.id, id, period);
    if (state.claims && state.claims[key]) return 'Already counted this period';
    return '';
  }

  function applyProductivity(id, done) {
    var lib = window.CrmProductivity;
    if (!lib) return '';
    var state = ensureProductivity();
    var task = taskRecord(id);
    if (!state || !task) return '';
    var person = lib.staffById(state.staffId) || lib.STAFF[0];
    var period = lib.periodKey(task, store.today);
    var key = lib.claimKey(person.id, task.id, period);
    if (done) {
      var result = lib.award({ task: task, staffId: person.id, onDate: store.today, claims: state.claims });
      if (result.repeat) return 'Marked complete. Already counted for this period.';
      state.claims[result.claimKey] = { points: result.points, timing: result.timing, onDate: store.today };
      state.awards.push({
        staffId: person.id,
        taskId: task.id,
        periodKey: result.periodKey,
        onDate: store.today,
        points: result.points,
        timing: result.timing,
      });
      return 'Marked complete. ' + result.points + ' points toward this week.';
    }
    var had = !!(state.claims && state.claims[key]);
    state.awards = (state.awards || []).filter(function (row) {
      return !(row.staffId === person.id && row.taskId === task.id && row.periodKey === period);
    });
    if (had) return 'Cleared. Those points come off, and this period does not pay twice.';
    return 'Cleared on this device.';
  }

  function saveWorkLog() {
    var lib = window.CrmProductivity;
    var person = currentStaff();
    if (!lib || !person) return;
    var desc = (ui.logDesc || (document.getElementById('log-desc') || {}).value || '').trim();
    var note = (ui.logNote || (document.getElementById('log-note') || {}).value || '').trim();
    var custom = lib.clampMinutes((document.getElementById('log-custom') || {}).value);
    var minutes = custom != null ? custom : ui.logMinutes;
    if (!desc && !ui.logCategory) { toast('bad', 'Pick a category or describe the work.'); return; }
    if (!minutes) { toast('bad', 'Add the minutes.'); return; }
    var cat = lib.LOG_CATEGORIES.filter(function (row) { return row.id === ui.logCategory; })[0] || lib.LOG_CATEGORIES[lib.LOG_CATEGORIES.length - 1];
    var scored = lib.scoreLog(cat.weightKey, minutes);
    var studentId = (ui.logStudent || (document.getElementById('log-student') || {}).value || '').trim();
    var student = logStudents().filter(function (row) { return row.id === studentId; })[0];
    var followBox = document.getElementById('log-follow');
    var row = {
      id: 'log-' + Date.now().toString(36),
      staffId: person.id,
      category: cat.id,
      weightKey: cat.weightKey,
      title: desc || cat.label,
      minutes: scored.minutes,
      points: scored.points,
      studentId: student ? student.id : '',
      studentName: student ? (student.first + ' ' + student.last) : '',
      note: note,
      onDate: store.today,
      status: 'pending',
      followUp: followBox && followBox.checked ? { open: true, note: note || desc || cat.label } : null,
      at: new Date().toISOString(),
    };
    var state = ensureProductivity();
    state.logs = state.logs || [];
    state.logs.unshift(row);
    ui.logDesc = '';
    ui.logNote = '';
    ui.logStudent = '';
    save();
    toast('ok', 'Logged. ' + row.points + ' points, pending a manager review. Nothing was sent.');
  }

  function findLog(id) {
    var state = ensureProductivity();
    return (state.logs || []).filter(function (row) { return row.id === id; })[0] || null;
  }

  function setLogStatus(id, status) {
    var row = findLog(id);
    if (!row) return;
    row.status = status;
    if (status === 'rejected') row.points = 0;
    save();
    toast('ok', status === 'approved' ? 'Approved. The points stay.' : 'Rejected. Those points come off.');
  }

  function adjustLog(id, minutes) {
    var lib = window.CrmProductivity;
    var row = findLog(id);
    if (!lib || !row || !minutes) return;
    var scored = lib.scoreLog(row.weightKey, minutes);
    row.minutes = scored.minutes;
    row.points = scored.points;
    row.status = 'adjusted';
    ui.logEdit = '';
    save();
    toast('ok', 'Adjusted to ' + row.minutes + ' minutes. ' + row.points + ' points.');
  }

  function closeFollowUp(id) {
    var row = findLog(id);
    if (!row || !row.followUp) return;
    row.followUp.open = false;
    save();
    toast('ok', 'Follow-up marked done.');
  }

  function toggleTask(id) {
    var initials = initialsOf();
    if (!initials) { toast('bad', 'Add 1 to 4 initials first.'); return; }
    var bag = deskState().done[schoolId()];
    var done = !bag[id];
    if (done) bag[id] = { at: new Date().toISOString(), initials: initials };
    else delete bag[id];
    var note = applyProductivity(id, done);
    save();
    if (uiLib.dataMode() !== 'live' || !uiLib.token()) {
      toast('ok', note || (done ? 'Marked complete on this device.' : 'Cleared on this device.'));
      return;
    }
    uiLib.api('/v1/desk/tasks', {
      method: 'POST',
      body: { action: done ? 'complete' : 'reopen', locationId: schoolId(), taskId: id, initials: initials },
    }).then(function (res) {
      if (res.offline) toast('bad', 'Saved on this device. The sandbox API is offline.');
      else if (!res.ok) toast('ok', 'Saved on this device. The sandbox did not store this check.');
      else toast('ok', 'Saved. Nothing was charged.');
    });
  }

  function rankLabel(row) {
    var school = row.locationId || '';
    var lvlup = school && String(school).indexOf('goninja') !== 0;
    var belt = row.rankName || '';
    if (lvlup && /recruit|ninja|white belt ninja|go ninja/i.test(String(belt))) belt = '';
    var bits = [];
    if (belt) bits.push(belt);
    if (row.legacyLevel) bits.push(row.legacyLevel);
    if (row.collarLevel) bits.push(row.collarLevel);
    return bits.join(' · ') || 'Member';
  }

  function mapMember(row) {
    row = row || {};
    var names = memberNameParts(row);
    var status = row.status || 'active';
    var last = names.last;
    return {
      id: row.id,
      first: names.first || 'Member',
      last: last,
      role: 'student',
      program: row.planName || row.plan_name || 'Member',
      programLabel: row.planName || row.plan_name || 'Member',
      programCode: row.program || '',
      belt: rankLabel(row),
      beltRank: row.beltRank || 'color',
      rankName: row.rankName || '',
      rankKey: row.rankKey || row.rank_key || '',
      legacyLevel: row.legacyLevel || '',
      collarLevel: row.collarLevel || '',
      stripes: 0,
      stripesNeed: 1,
      school: memberSchoolId(row) || schoolId(),
      plan: row.planName || row.plan_name || 'Membership',
      planCents: row.amountCents || 0,
      status: status,
      tag: status === 'active' ? 'Active' : status,
      soldBy: '',
      card: row.cardExpired ? 'expired' : 'ok',
      note: '',
      familyId: row.familyId || row.family_id || '',
      familyName: row.familyName || row.family_name || last,
      familyLast: row.familyLast || last,
      guardianName: row.guardianName || row.guardian_name || '',
      nextBillOn: row.nextBillOn || '',
      live: true,
    };
  }

  /**
   * Asks the server for the students that match, from the draw of the box that needs them. Every box has its own answer
   * (`slot`), so Find over a message never takes the message's rows. The server knows what the loaded roster does not:
   * parents, emails, phone numbers, and students who left. `at.place` is one school, and nothing is every school of this
   * login. `at.side` is LVLUP or Go Ninja. `at.find` adds leads and the ones who left. `at.leads` adds open leads only.
   */
  function studentSearch(slot, query, at) {
    var now = ui.studentSearches[slot] || (ui.studentSearches[slot] = { key: '', state: '', hits: [], more: false });
    var q = String(query || '').trim().slice(0, 80);
    var params = ['q=' + encodeURIComponent(q), 'limit=25'];
    if (at.find) params.push('find=1');
    if (at.leads) params.push('leads=1');
    if (at.place && at.place !== 'all') params.push('locationId=' + encodeURIComponent(at.place));
    if (at.side && at.side !== 'both') params.push('side=' + at.side);
    var key = liveDesk() && liveSignedIn() && q.length > 1 ? params.join('&') : '';
    if (now.key === key) return now;
    now.key = key;
    now.hits = [];
    now.more = false;
    now.state = key ? 'loading' : '';
    if (key) uiLib.api('/v1/members/search?' + key).then(function (res) {
      // Another person signed in while this one was asked. The box on the page asks again.
      if (ui.studentSearches[slot] !== now) { keepTyping(); return; }
      if (now.key !== key) return;
      var ok = res.ok && res.body && Array.isArray(res.body.members);
      now.state = ok ? 'ready' : 'error';
      // A page that is newer than the server, or older, never shows a school this login or this side does not have.
      now.hits = ok ? res.body.members.filter(function (hit) { return hit && hit.id && maySeeSchool(hit.locationId) && (!at.side || inSide(hit.locationId)) && (!at.place || at.place === 'all' || hit.locationId === at.place); }) : [];
      now.more = ok && (res.body.more == null ? res.body.members.length >= 25 : res.body.more === true);
      (at.drawn || keepTyping)();
    });
    return now;
  }
  function searchAgain(slot) { if (ui.studentSearches[slot]) ui.studentSearches[slot].key = '-'; }
  function findSearch() { return studentSearch('find', ui.cmdQuery, { side: sideNow(), find: true }); }
  /** The schools this login can search on this side. */
  function severalSchools() { return previewSchools().filter(function (row) { return inSide(row.id) && maySeeSchool(row.id); }).length > 1; }
  function everySchoolButton(act) {
    return '<button type="button" class="big" data-act="' + act + '">' + (sideNow() === 'goninja' ? 'Search both locations' : 'Search all schools') + '</button>';
  }

  /** An answer as the rows of a list. */
  function searchRows(search) {
    return search.hits.map(function (hit) {
      var place = uiLib.school(hit.locationId);
      return {
        kind: hit.kind === 'lead' ? 'lead' : 'member',
        id: hit.id,
        title: hit.name || 'Student',
        belt: hit.rank || '',
        age: hit.age,
        parent: hit.parent || '',
        status: hit.status || '',
        locationId: hit.locationId,
        familyName: hit.familyName || '',
        schoolName: place && place.name ? place.name : '',
        alsoAt: hit.alsoAt || [],
        program: hit.membership || '',
      };
    });
  }

  function pullLiveMembers() {
    if (uiLib.dataMode() !== 'live' || !liveSignedIn()) return;
    if (ui.liveMembersState !== 'ready') ui.liveMembersState = 'loading';
    ui.liveMembersSeq += 1;
    var seq = ui.liveMembersSeq;
    uiLib.api('/v1/members?scope=staff').then(function (res) {
      // A refused answer from before a new sign-in must not replace the newer load.
      if (seq !== ui.liveMembersSeq) return;
      if (res.ok && res.body && Array.isArray(res.body.members)) {
        ui.liveMembers = res.body.members.map(mapMember);
        ui.liveMembersState = 'ready';
        ui.liveMembersError = '';
        render();
        return;
      }
      ui.liveMembers = [];
      ui.liveMembersState = 'error';
      if (res.offline) {
        ui.liveMembersError = liveDesk()
          ? 'The CRM did not answer. The roster could not be loaded.'
          : 'The desk is offline. The roster could not be loaded.';
      } else if (res.status === 401 || res.status === 403) {
        ui.liveMembersError = 'Sign in was not accepted for the roster. Nothing was charged.';
        ui.liveNote = liveDesk()
          ? 'Sign in was not accepted for the roster. Nothing was charged.'
          : 'Sign in was not accepted for the roster. The sample studio stays. Nothing was charged.';
      } else {
        ui.liveMembersError = 'The live roster could not be loaded.';
      }
      render();
    });
  }

  // Runs from render, so it only starts the first load. After an error the state
  // stays 'error' until Retry or pullLive() (a new sign-in) asks again. Loading
  // here on an error would refetch on every render, without end.
  function ensureLiveMembers() {
    if (!liveDesk() || !liveSignedIn()) return;
    if (ui.liveMembersState) return;
    pullLiveMembers();
  }

  /** The month's totals are only for a login with Revenue. The server decides; this keeps from asking for a refusal. */
  function seesTotals() {
    return !liveDesk() || ((ui.access ? ui.access.revenue === true : ui.canFinance === true || ui.allowedSchools == null) && moneyAt(currentScope() || 'all'));
  }

  /** The school in the top bar. "All schools" is one question for an owner, and one per school for anybody else. */
  function totalScopes() {
    if (!liveDesk()) return ['all'];
    var scope = currentScope();
    if (scope && scope !== 'all') return [scope];
    return ui.moneySchools ? ui.moneySchools.slice() : ui.allowedSchools == null ? ['all'] : ui.allowedSchools.slice();
  }

  /** One summary out of several schools' summaries. */
  function addTotals(list) {
    if (list.length === 1) return list[0];
    function add(rows, idOf, field) {
      var by = {};
      rows.forEach(function (row) {
        var id = idOf(row);
        if (by[id]) by[id][field] += row[field] || 0;
        else { by[id] = Object.assign({}, row); by[id][field] = row[field] || 0; }
      });
      return Object.keys(by).map(function (id) { return by[id]; });
    }
    function all(key) { return list.reduce(function (rows, one) { return rows.concat(one[key] || []); }, []); }
    var tiles = {};
    ['collected', 'stillExpected', 'pastDue'].forEach(function (key) {
      tiles[key] = { cents: list.reduce(function (sum, one) { return sum + ((one.tiles[key] && one.tiles[key].cents) || 0); }, 0) };
    });
    // Counts and dates too, when every school sent them. Families are not added: one can owe at two schools.
    function every(key, field) { return list.every(function (one) { return one.tiles[key] && one.tiles[key][field] != null; }); }
    function sum(key, field) { return list.reduce(function (n, one) { return n + one.tiles[key][field]; }, 0); }
    ['salesTax', 'cardFees'].forEach(function (key) { if (every(key, 'cents')) tiles[key] = { cents: sum(key, 'cents') }; });
    if (every('stillExpected', 'count')) Object.assign(tiles.stillExpected, { count: sum('stillExpected', 'count'), beforeCount: every('stillExpected', 'beforeCount') ? sum('stillExpected', 'beforeCount') : 0, unsureCount: every('stillExpected', 'unsureCount') ? sum('stillExpected', 'unsureCount') : 0, from: list[0].tiles.stillExpected.from, through: list[0].tiles.stillExpected.through });
    if (every('pastDue', 'count')) tiles.pastDue.count = sum('pastDue', 'count');
    if (every('pastDue', 'gymdesk')) tiles.pastDue.gymdesk = list.reduce(function (all, one) { return { cents: all.cents + one.tiles.pastDue.gymdesk.cents, count: all.count + one.tiles.pastDue.gymdesk.count }; }, { cents: 0, count: 0 });
    return {
      asOf: list[0].asOf, tiles: tiles, months: add(all('months'), function (row) { return row.key; }, 'collectedCents'),
      categories: add(all('categories'), function (row) { return row.id || row.label; }, 'cents').sort(function (a, b) { return b.cents - a.cents; }),
    };
  }

  function pullBillingSummary() {
    ui.billingError = '';
    var seq = ui.billingSeq = (ui.billingSeq || 0) + 1;
    if (!seesTotals() || (sideNow() === 'goninja' && sideAsks())) { ui.liveBilling = null; return; }
    var scopes = totalScopes();
    if (!scopes.length) { ui.liveBilling = null; ui.billingError = 'This login has no school yet.'; return; }
    if (ui.billingFor !== scopes.join()) ui.liveBilling = null;
    ui.billingFor = scopes.join();
    Promise.all(scopes.map(function (scope) { return uiLib.api('/v1/financials/summary?scope=' + encodeURIComponent(scope) + '&period=month'); })).then(function (replies) {
      if (seq !== ui.billingSeq) return;
      var good = replies.filter(function (res) { return res.ok && res.body && res.body.tiles; });
      // Never zeros, or some of the schools, in place of an answer.
      ui.liveBilling = good.length === replies.length ? addTotals(good.map(function (res) { return res.body; })) : null;
      if (!ui.liveBilling) ui.billingError = 'These totals did not load.';
      ui.holdScroll = true;
      render();
    });
  }

  function pullLive() {
    // A new sign-in, school, or data mode may load what was refused before.
    if (ui.privateLessonsError) { ui.privateLessonsAsked = false; ui.privateLessonsError = ''; }
    if (window.CrmPosDesk && window.CrmPosDesk.clearLoadError) window.CrmPosDesk.clearLoadError();
    if (window.CrmMembersList && window.CrmMembersList.clearLoadError) window.CrmMembersList.clearLoadError();
    if (uiLib.dataMode() !== 'live') {
      ui.liveNote = '';
      ui.chargesOn = false;
      ui.posChargesOn = false;
      ui.manualPaymentsOn = false;
      ui.cardOnFileOn = false;
      ui.cardUpdateLinksOn = false;
      ui.liveChannels = [];
      ui.msgReview = null;
      ui.liveThreads = null;
      ui.thread = null;
      ui.center = null;
      ui.liveMembers = null;
      ui.liveMembersSeq += 1;
      ui.liveMembersState = '';
      ui.liveMembersError = '';
      ui.liveBilling = null;
      ui.billingSeq = (ui.billingSeq || 0) + 1;
      ui.liveShifts = null;
      ui.liveEvents = null;
      ui.liveEventsError = '';
      ui.crmTodayError = '';
      ui.growthCells = null;
      ui.growthNote = '';
      ui.hqLive = null;
      ui.pipelineLive = null;
      ui.socialLive = null;
      ui.audPreview = null;
      return;
    }
    ui.liveNote = liveDesk() ? '' : 'Connecting to the live sandbox…';
    uiLib.api('/v1/health').then(function (res) {
      if (res.offline) ui.liveNote = liveDesk()
        ? 'The CRM is not answering. Check the internet connection. Nothing you do here is saved until it is back.'
        : 'The sandbox API is offline. Showing the sample studio. Nothing was charged.';
      else if (res.ok && res.body) {
        ui.chargesOn = res.body.charges === true || res.body.billingFlag === '1';
        ui.posChargesOn = res.body.posChargesFlag === '1';
        ui.manualPaymentsOn = res.body.manualPaymentsFlag === '1';
        ui.cardOnFileOn = res.body.cardOnFileFlag === '1';
        ui.cardUpdateLinksOn = res.body.cardUpdateLinksFlag === '1';
        ui.liveNote = liveDesk()
          ? (ui.chargesOn ? '' : 'Card charges are turned off right now.')
          : (ui.chargesOn ? 'Live sandbox. Charges are on.' : 'Live sandbox. Charges are off.');
      } else ui.liveNote = liveDesk()
        ? 'Something is wrong with the CRM. Wait a minute, then reload this page.'
        : 'The sandbox answered in an unexpected way. This desk will not send a charge.';
      if (res.ok && res.body && res.body.outboundMode) ui.outboundMode = res.body.outboundMode;
      if (res.ok && res.body) {
        var canSend = res.body.staffMessages === '1' && res.body.outboundMode === 'live';
        ui.liveChannels = [canSend && res.body.smsDelivery === '1' ? 'sms' : '', canSend && res.body.emailDelivery === '1' ? 'email' : ''];
      }
      render();
    });
    if (liveDesk()) {
      // The next person to sign in opens on their own school.
      if (!liveSignedIn()) { ui.schoolPicked = false; return; }
      pullLiveDesk();
      pullLiveEvents();
      pullLiveMembers();
      pullAccount();
      if (center() && (sideNow() === 'both' || !window.CrmSide.waiting())) center().poll(centerCtx());
      if (ui.tab === 'inbox') pullInbox();
      return;
    }
    uiLib.api('/v1/pro-shop/items').then(function (res) {
      if (res.ok && res.body && res.body.items) {
        ui.liveNote = ui.chargesOn ? 'Live sandbox catalog. Charges are on.' : 'Live sandbox catalog. Charges are off.';
        render();
      }
    });
    pullGrowth();
    if (!liveSignedIn()) return;
    pullLiveEvents();
    pullLiveMembers();
    uiLib.api('/v1/pro-shop/orders').then(function (res) {
      if (!res.ok || !res.body || !res.body.orders) return;
      res.body.orders.forEach(function (order) {
        if (store.orders.some(function (row) { return row.id === order.id; })) return;
        store.orders.push({
          id: order.id,
          personId: order.memberId,
          lines: order.lines || [],
          fulfillmentMethod: order.fulfillmentMethod,
          pickupLocationId: order.pickupLocationId,
          shippingAddress: order.shippingAddress,
          shippingCents: order.shippingCents || 0,
          trackingNumber: order.trackingNumber,
          fulfillmentStatus: order.fulfillmentStatus,
          subtotalCents: order.subtotalCents || 0,
          totalCents: order.totalCents || 0,
          live: true,
        });
      });
      save();
      render();
    });
    uiLib.api('/v1/staff-schedule').then(function (res) {
      if (res.ok && res.body && res.body.shifts) { ui.liveShifts = res.body.shifts; render(); }
    });
    pullBillingSummary();
    uiLib.api('/v1/desk/tasks?locationId=' + encodeURIComponent(schoolId())).then(function (res) {
      if (res.status === 404) ui.liveNote = 'Live sandbox is up. Task sync arrives with the next API deploy. Checks stay on this device. ' + (ui.chargesOn ? 'Charges are on.' : 'Charges are off.');
    });
    uiLib.api('/v1/studio/overview?asOf=' + encodeURIComponent(store.today) + '&locationId=' + encodeURIComponent(schoolId())).then(function (res) {
      if (res.ok && res.body && res.body.pulse && res.body.charges === false) {
        ui.remoteStudio = res.body;
        render();
      }
    });
    pullAccount();
    pullTuition();
    pullHq();
    pullCrmVitals();
    if (center()) center().poll(centerCtx());
    if (ui.tab === 'inbox') pullInbox();
    if (ui.tab === 'radar' && window.CrmRetentionRadar) window.CrmRetentionRadar.pull(radarCtx());
    if (ui.tab === 'family-groups' && window.CrmFamilyGroups) window.CrmFamilyGroups.pull(familyGroupsCtx(), true);
    if (ui.peopleView === 'pipeline') pullPipeline();
    if (ui.peopleView === 'ads') pullAds();
    if (ui.peopleView === 'social') pullSocial();
    // A link opened these before the sign-in was back.
    if (ui.classOpen) pullSessionRoster(ui.classOpen);
    if (ui.drawer && !(ui.memberDesk || {})[ui.drawer]) openMember(ui.drawer);
  }

  function pullTuition() {
    if (uiLib.dataMode() !== 'live' || !uiLib.token()) { ui.remoteTuition = null; return; }
    var scope = store.schoolScope || 'all';
    uiLib.api('/v1/reports/scheduled-tuition?location_id=' + encodeURIComponent(scope) + '&months=12&asOf=' + encodeURIComponent(store.today)).then(function (res) {
      if (res.ok && res.body && res.body.charges === false && res.body.locationId === (store.schoolScope || 'all')) {
        ui.remoteTuition = res.body;
        render();
      }
    });
  }

  function pullAccount() {
    if (uiLib.dataMode() !== 'live' || !liveSignedIn()) return;
    uiLib.api('/v1/me').then(function (res) {
      var first = !ui.accountAnswered;
      ui.accountAnswered = true;
      if (res.ok && res.body) ui.actorCoach = res.body.platformRole === 'coach';
      if (first && ui.peopleView === 'pipeline') pullFamilyHolds();
      if (!res.ok || !res.body) return;
      // On the live desk /v1/staff/me says which schools, whichever of the two answers first.
      ui.actorRole = res.body.platformRole || (res.body.role === 'admin' ? 'owner' : '');
      ui.actorGuessed = res.body.roleAssumed === true;
      if (!ui.schoolsKnown) ui.allowedSchools = (res.body.role === 'admin' && !(res.body.locationIds && res.body.locationIds.length)) ? null : (res.body.locationIds || []);
      ui.seesMoney = res.body.access ? res.body.access.revenue === true : res.body.role === 'admin' || res.body.canFinance === true;
      setActor(res.body.email || '');
      // This answer often has no name. /v1/staff/me does, whichever of the two comes first.
      ui.actorName = res.body.name || ui.actorName || '';
      ui.actorFirstName = res.body.firstName || ui.actorFirstName || '';
      // Names, emails, and birthdays are changed by a lead or an admin. The server holds the rule.
      ui.access = res.body.access || null;
      ui.mayPublish = !res.body.platformRole || ['owner', 'school_lead', 'ops'].indexOf(res.body.platformRole) >= 0;
      ui.actorOwner = res.body.role === 'admin' || res.body.platformRole === 'owner';
      ui.actorLead = res.body.role === 'admin' || res.body.platformRole === 'owner' || res.body.platformRole === 'school_lead';
      if (ui.actorLead && liveDesk() && sideNow() !== 'goninja') window.CrmCheckIn.loadAhead(checkInCtx()); // classes are LVLUP's
      uiLib.api('/v1/me/prefs').then(function (prefs) {
        var saved = prefs.ok && prefs.body ? prefs.body.home_school : '';
        ui.savedHome = saved || '';
        // A school picked while this was on its way stays picked, and so does the school of a link this login can
        // open. On a side, the saved school waits for Both.
        if (saved && !ui.schoolPicked && !ui.schoolLink && saved !== (store.schoolScope || 'all') && sideNow() === 'both') applyScope(saved, true);
        else render();
      });
    });
  }

  document.getElementById('app').addEventListener('mousedown', function (event) {
    var btn = event.target && event.target.closest && event.target.closest('[data-act="compose-insert-tag"], [data-act="compose-insert-link"], [data-act="compose-link-open"]');
    if (btn) event.preventDefault();
  });
  document.getElementById('app').addEventListener('click', onClick);
  document.getElementById('app').addEventListener('dragstart', function (event) {
    var card = event.target.closest('[data-drag]');
    if (!card || !event.dataTransfer) return;
    event.dataTransfer.setData('text/plain', card.getAttribute('data-drag'));
    event.dataTransfer.effectAllowed = 'move';
  });
  document.getElementById('app').addEventListener('dragover', function (event) {
    if (event.target.closest('[data-stage]')) event.preventDefault();
  });
  document.getElementById('app').addEventListener('drop', function (event) {
    var col = event.target.closest('[data-stage]');
    if (!col || !event.dataTransfer) return;
    event.preventDefault();
    if (window.CrmGrowth) window.CrmGrowth.move(event.dataTransfer.getData('text/plain'), col.getAttribute('data-stage'), studioCtx());
  });
  function inEventForm(el) { return !!ui.eventEditor && !!el && !!el.closest && !!el.closest('[data-event-editor]'); }
  // Enter in a form of ours never loads the page again. Each form has its own button.
  document.addEventListener('submit', function (event) { if (event.target && event.target.getAttribute && !event.target.getAttribute('action')) event.preventDefault(); });
  document.getElementById('app').addEventListener('input', function (event) {
    if (noteInput(event.target)) return;
    if (window.CrmFamilyRequests && window.CrmFamilyRequests.joinInput(event.target)) return;
    if (window.CrmMemberInfo && window.CrmMemberInfo.onInput(event.target, ui)) return;
    if (partyDesk() && partyDesk().onInput(event.target, partyCtx())) return;
    if (shiftDesk() && shiftDesk().onInput(event.target)) return;
    if (/^(gh|ak|cd|gk|gb|gc)-/.test(event.target.id || '') && gnFiles().some(function (file) { return file.onInput && file.onInput(event.target, gnCtx()); })) return;
    if (tournamentDesk() && tournamentDesk().onInput(event.target, eventLiveCtx())) return;
    if (window.CrmMemberEdit && window.CrmMemberEdit.onInput(event.target, ui)) return;
    if (window.CrmClassBook && window.CrmClassBook.onInput(event.target, ui)) return;
    if (window.CrmPipeStep && window.CrmPipeStep.onInput(event.target, ui)) return;
    if (window.CrmEventMessages && window.CrmEventMessages.onInput(event.target, eventMessagesCtx())) return;
    if (event.target.id === 'roster-q') { rosterFind(event.target.getAttribute('data-event')).q = event.target.value; pullRosterFind(); return; }
    if (event.target.id === 'pm-card-exp') { typeExpiry(event.target); return; }
    if (window.CrmCheckIn && window.CrmCheckIn.onInput(event.target, checkInCtx())) return;
    if (leadDesk() && leadDesk().onInput(event.target, leadCtx())) return;
    if (liveDesk() && window.CrmClassList && window.CrmClassList.onInput && window.CrmClassList.onInput(event.target, classListCtx())) return;
    if (membersList() && membersList().onInput && membersList().onInput(event.target, membersListCtx())) return;
    if (ui.tab === 'pos' && window.CrmPosDesk && window.CrmPosDesk.onInput(event)) {
      ui.holdScroll = true;
      render();
      var posBox = document.getElementById(event.target.id);
      if (posBox && posBox.focus) {
        posBox.focus();
        try { posBox.setSelectionRange(posBox.value.length, posBox.value.length); } catch (err) { /* select */ }
      }
      return;
    }
    if (event.target.id === 'bb-mt-form' || event.target.id === 'bb-mt-weapons' || event.target.id === 'bb-mt-spar') {
      var formScore = Number((document.getElementById('bb-mt-form') || {}).value) || 0;
      var weaponScore = Number((document.getElementById('bb-mt-weapons') || {}).value) || 0;
      var sparScore = Number((document.getElementById('bb-mt-spar') || {}).value) || 0;
      var live = document.getElementById('bb-mt-live');
      if (live) live.textContent = 'This midterm totals ' + (formScore + weaponScore + sparScore) + ' of 10.';
      return;
    }
    if (event.target.id === 'ref-referrer') {
      ui.referrerQuery = event.target.value;
      ui.holdScroll = true;
      render();
      var referrerBox = document.getElementById('ref-referrer');
      if (referrerBox) { referrerBox.focus(); referrerBox.setSelectionRange(referrerBox.value.length, referrerBox.value.length); }
    }
    if (event.target.id === 'plan-total' || event.target.id === 'plan-count') {
      if (event.target.id === 'plan-total') ui.planTotal = event.target.value;
      else ui.planCount = Math.max(2, Math.min(24, parseInt(event.target.value, 10) || 2));
      var planFocusId = event.target.id;
      ui.holdScroll = true;
      render();
      var planBox = document.getElementById(planFocusId);
      if (planBox) { planBox.focus(); try { planBox.setSelectionRange(planBox.value.length, planBox.value.length); } catch (e) { /* number input */ } }
      return;
    }
    if (settingsDesk() && settingsDesk().change(event.target, settingsCtx(), false)) return;
    if (membershipsDesk() && membershipsDesk().change(event.target, settingsCtx())) return;
    if (window.CrmPlanChange && window.CrmPlanChange.change(event.target, planChangeCtx(), false)) return;
    if (event.target.id === 'gd-import') ui.gdImportText = event.target.value;
    if (event.target.getAttribute && event.target.getAttribute('data-act') === 'mp-field') {
      var mpEdit = mpForm(event.target.getAttribute('data-key'));
      mpEdit[event.target.getAttribute('data-field')] = event.target.value;
      // A warning or result describes the old values. Take it off without a full
      // render, which would drop the cursor.
      mpEdit.dupes = null;
      mpEdit.status = null;
      // What it pays for was asked about the amount and the person that were there.
      var mpAsked = ['amount', 'payer', 'category', 'once'].indexOf(event.target.getAttribute('data-field')) >= 0;
      if (mpAsked) { mpEdit.share = null; mpEdit.covers = ''; }
      // Tuition asks one more question.
      if (event.target.getAttribute('data-field') === 'category') { mpRender(); return; }
      var mpCard = event.target.closest('.mp-card');
      if (mpCard) mpCard.querySelectorAll('.mp-dupes, .mp-status' + (mpAsked ? ', .mp-covers' : '')).forEach(function (el) { el.remove(); });
      return;
    }
    if (event.target.getAttribute && event.target.getAttribute('data-act') === 'ct-field') { ui.contentForm[event.target.getAttribute('data-field')] = event.target.value; return; }
    if (event.target.getAttribute && event.target.getAttribute('data-act') === 'bt-field') { ui.btForm[event.target.getAttribute('data-field')] = event.target.value; return; }
    if (event.target.getAttribute && event.target.getAttribute('data-act') === 'sn-field') { ui.senseiForm = ui.senseiForm || {}; ui.senseiForm[event.target.getAttribute('data-field')] = event.target.type === 'checkbox' ? event.target.checked : event.target.value; return; }
    if (event.target.id === 'sn-test') { ui.senseiTest = event.target.value; return; }
    if (event.target.id === 'ref-code') ui.referrerCode = event.target.value;
    if (event.target.id === 'ref-friend') ui.referrerFriend = event.target.value;
    if (event.target.id === 'ref-email') ui.referrerEmail = event.target.value;
    if (event.target.id === 'ref-reason') ui.referrerReason = event.target.value;
    if (event.target.id === 'pf-dob' && window.CrmProfile) window.CrmProfile.paintAge(event.target.value, store.today);
    if (event.target.classList && event.target.classList.contains('gd-choice') && event.target.getAttribute('data-key') === 'cancelNoticeUnit') {
      var unitLib = window.CrmGymdeskSettings;
      var unitState = unitLib ? policyState(ui.adminSchool || 'waunakee') : null;
      if (unitLib && unitState) {
        var unitApplied = unitLib.applyBooking(unitState.booking, { type: 'choice', key: 'cancelNoticeUnit', value: event.target.value });
        if (!unitApplied.locked) unitState.booking = unitApplied.draft;
        ui.holdScroll = true;
        render();
      }
      return;
    }
    if (event.target.classList && event.target.classList.contains('gd-num')) {
      var numLib = window.CrmGymdeskSettings;
      var numState = numLib ? policyState(ui.adminSchool || 'waunakee') : null;
      if (numLib && numState) {
        var numPanel = event.target.getAttribute('data-panel') || 'booking';
        var numKey = event.target.getAttribute('data-key');
        var numValue = event.target.value;
        var numApplied = numPanel === 'membership'
          ? numLib.applyMembership(numState.membership, { type: 'number', key: numKey, value: numValue })
          : (numPanel === 'attendance'
            ? numLib.applyAttendance(numState.attendance, { type: 'number', key: numKey, value: numValue })
            : (numPanel === 'shop'
              ? numLib.applyShop(numState.shop, { type: 'number', key: numKey, value: numValue })
              : numLib.applyBooking(numState.booking, { type: 'number', key: numKey, value: numValue })));
        if (!numApplied.locked) {
          var numDraft = numPanel === 'membership' ? 'membership' : (numPanel === 'attendance' ? 'attendance' : (numPanel === 'shop' ? 'shop' : 'booking'));
          numState[numDraft] = numApplied.draft;
        }
      }
      return;
    }
    if (event.target.id === 'cmd-q') {
      ui.cmdQuery = event.target.value;
      ui.cmdActive = 0;
      ui.cmdAll = false;
      ui.holdScroll = true;
      ensureLiveMembers();
      render();
      var typed = document.getElementById('cmd-q');
      if (typed) { typed.focus(); typed.setSelectionRange(typed.value.length, typed.value.length); }
      return;
    }
    if (event.target.id === 'pipe-event-q') {
      ui.pipeEventQ = event.target.value;
      ui.holdScroll = true;
      render();
      var eventBox = document.getElementById('pipe-event-q');
      if (eventBox && eventBox.focus) { eventBox.focus(); if (eventBox.setSelectionRange) eventBox.setSelectionRange(eventBox.value.length, eventBox.value.length); }
      return;
    }
    if (event.target.id === 'pipe-q') {
      ui.pipeQ = event.target.value;
      ui.holdScroll = true;
      pullPipeline();
      return;
    }
    if (event.target.id === 'people-q' && liveDesk() && ui.peopleView === 'leads') {
      ui.query = event.target.value;
      ui.leadOffset = 0;
      pullLiveLeads();
      return;
    }
    if (event.target.id === 'people-q' || event.target.id === 'family-find' || event.target.id === 'profile-family-q') {
      if (event.target.id === 'family-find' || event.target.id === 'profile-family-q') {
        ui.familyQuery = event.target.value;
        ui.holdScroll = true;
      } else {
        ui.query = event.target.value;
        if (event.target.id === 'people-q') ui.rosterPage = 1;
        if (event.target.id === 'people-q' && liveDesk()) {
          ensureLiveMembers();
        }
      }
      render();
      var box = document.getElementById(event.target.id);
      if (box) { box.focus(); box.setSelectionRange(box.value.length, box.value.length); }
    }
    if (event.target.id === 'staff-draft') ui.draft = event.target.value;
    if (event.target.id === 'msg-body') ui.msgBody = event.target.value;
    if (event.target.id === 'msg-subject') ui.msgSubject = event.target.value;
    if (event.target.id === 'msg-typed' && ui.msgTyped) ui.msgTyped.value = event.target.value;
    if (event.target.id === 'event-name') ui.eventName = event.target.value;
    if (inEventForm(event.target)) { ui.eventTyped = true; paintPriceNote(); }
    if (event.target.id === 'desk-initials') deskState().initials = event.target.value;
    if (event.target.id === 'one-title') ui.oneTitle = event.target.value;
    if (event.target.id === 'log-desc') ui.logDesc = event.target.value;
    if (event.target.id === 'log-note') ui.logNote = event.target.value;
    if (event.target.id === 'one-phase') ui.onePhase = event.target.value;
    if (event.target.classList && event.target.classList.contains('spend-input')) {
      ui.spendDraft[event.target.getAttribute('data-key')] = event.target.value;
    }
    if (event.target.id === 'social-media') ui.socialMedia = event.target.value;
    if (event.target.id === 'social-caption') ui.socialCaption = event.target.value;
    if (event.target.id === 'social-context') ui.socialContext = event.target.value;
    if (event.target.id === 'aud-agemin') ui.audAgeMin = event.target.value;
    if (event.target.id === 'aud-agemax') ui.audAgeMax = event.target.value;
    if (event.target.id === 'review-message') ui.reviewMessage = event.target.value;
    if (event.target.id === 'pay-from') ui.payFrom = event.target.value;
    if (event.target.id === 'pay-to') ui.payTo = event.target.value;
    if (event.target.classList && event.target.classList.contains('pay-rate-input')) {
      ui.payRateDraft[event.target.getAttribute('data-id')] = event.target.value;
    }
    if (event.target.classList && event.target.classList.contains('review-link-input')) {
      ui.reviewLinkDraft[event.target.getAttribute('data-id')] = event.target.value;
    }
    if (event.target.classList && event.target.classList.contains('milestone-delay')) {
      var mdKey = event.target.getAttribute('data-key');
      var mdParts = mdKey.split('|');
      var mdCur = reviewMilestoneState(mdParts[0], mdParts[1]);
      ui.milestoneDraft[mdKey] = { enabled: mdCur.enabled, delayHours: Number(event.target.value) || 0, channel: mdCur.channel };
    }
    if (event.target.id === 'aud-query') {
      ui.audQuery = event.target.value;
      ui.holdScroll = true;
      ensureLiveMembers();
      render();
      var ab = document.getElementById('aud-query');
      if (ab) { ab.focus(); ab.setSelectionRange(ab.value.length, ab.value.length); }
    }
    if (event.target.id && String(event.target.id).indexOf('hold-') === 0) { paintHoldPreview(); return; }
    if (event.target.id === 'msg-body') {
      ui.msgBody = event.target.value;
      var countEl = document.getElementById('msg-count');
      if (countEl && ui.audChannel === 'sms' && window.CrmMessageMerge) {
        countEl.textContent = window.CrmMessageMerge.smsCountLabel(ui.msgBody, composeSamplePerson());
      }
      var previewEl = document.getElementById('msg-preview');
      if (previewEl && window.CrmMessageMerge) {
        var sampleNow = composeSamplePerson();
        var renderedNow = window.CrmMessageMerge.renderStaffMessage(ui.msgBody, sampleNow);
        var p = previewEl.querySelector('p:last-child');
        if (p) p.innerHTML = wordsHtml(renderedNow.ok ? renderedNow.text : ui.msgBody);
      }
    }
    if (event.target.id === 'compose-link-query') {
      ui.composeLinkQuery = event.target.value;
      ui.holdScroll = true;
      render();
      var lq = document.getElementById('compose-link-query');
      if (lq) { lq.focus(); lq.setSelectionRange(lq.value.length, lq.value.length); }
    }
    if (event.target.id === 'msg-subject') ui.msgSubject = event.target.value;
    if (event.target.id === 'ask-q' || event.target.id === 'metrics-q') ui.askText = event.target.value;
    if (event.target.id === 'quiz-person') ui.quizPerson = event.target.value;
    if (window.CrmHousehold && event.target.closest && event.target.closest('#hh-card')) window.CrmHousehold.typed();
  });
  function paintHoldPreview() {
    if (!window.CrmHoldSheet) return;
    var holdEnd = document.getElementById('hold-end');
    var holdInd = document.getElementById('hold-indefinite');
    if (holdEnd && holdInd) holdEnd.disabled = !!holdInd.checked;
    var holdRead = window.CrmHoldSheet.read(document);
    ui.holdDraft = {
      startOn: holdRead.startOn, endOn: holdRead.endOn, indefinite: holdRead.indefinite,
      billingMode: holdRead.billingMode, feeDollars: (holdRead.holdFeeCents / 100).toFixed(2),
      applyCredit: holdRead.applyCredit, extendMembership: holdRead.extendMembership,
      removeBookings: holdRead.removeBookingsInWindow, reason: holdRead.reason,
    };
    var whoHold = findPerson(ui.drawer);
    var card = document.getElementById('hold-preview');
    if (!card) return;
    card.outerHTML = window.CrmHoldSheet.previewHtml(window.CrmHoldSheet.preview({
      startOn: holdRead.startOn,
      endOn: holdRead.endOn,
      indefinite: holdRead.indefinite,
      billingMode: holdRead.billingMode,
      amountCents: whoHold && whoHold.planCents ? whoHold.planCents : 20900,
      cycle: 'monthly',
      nextBillOn: rules.addDays(store.today, 30),
      paidThroughOn: store.today,
      holdFeeCents: holdRead.holdFeeCents,
      applyCredit: holdRead.applyCredit,
      extendMembership: holdRead.extendMembership,
      bookingsInWindow: holdRead.removeBookingsInWindow ? 1 : 0,
    }));
  }
  document.getElementById('app').addEventListener('change', function (event) {
    if (shiftDesk() && shiftDesk().onChange(event.target)) return;
    if (inEventForm(event.target)) { ui.eventTyped = true; paintPriceNote(); }
    if (event.target.id && String(event.target.id).indexOf('hold-') === 0) { paintHoldPreview(); return; }
    if (window.CrmFirstClass && window.CrmFirstClass.onInput(event.target, firstCtx())) return;
    if (event.target.id === 'life-loc') { ui.transferDraft = readTransfer(); ui.transferDraft.planId = ''; ui.holdScroll = true; render(); return; }
    if (event.target.id === 'msg-typed-school' && ui.msgTyped) { captureMsgDraft(); ui.msgTyped.school = event.target.value; ui.holdScroll = true; render(); return; }
    if (event.target.id === 'msg-typed' && ui.msgTyped) { ui.msgTyped.value = event.target.value; return; }
    if (settingsDesk() && settingsDesk().change(event.target, settingsCtx(), true)) return;
    if (membershipsDesk() && membershipsDesk().change(event.target, settingsCtx())) return;
    if (window.CrmPlanChange && window.CrmPlanChange.change(event.target, planChangeCtx(), true)) return;
    if (event.target.classList && event.target.classList.contains('gd-choice') && event.target.getAttribute('data-key') === 'cancelNoticeUnit') {
      var unitLib = window.CrmGymdeskSettings;
      var unitState = unitLib ? policyState(ui.adminSchool || 'waunakee') : null;
      if (unitLib && unitState) {
        var unitApplied = unitLib.applyBooking(unitState.booking, { type: 'choice', key: 'cancelNoticeUnit', value: event.target.value });
        if (!unitApplied.locked) unitState.booking = unitApplied.draft;
        ui.holdScroll = true;
        render();
      }
      return;
    }
    var staffAct = event.target.getAttribute && event.target.getAttribute('data-act');
    if (staffAct === 'staff-field') {
      staffDraft()[event.target.getAttribute('data-key')] = event.target.value;
      return;
    }
    if (staffAct === 'staff-preset') {
      var presetDraft = staffDraft();
      presetDraft.preset = event.target.value;
      presetDraft.access = copyAccess((ACCESS_PRESETS[presetDraft.preset] || ACCESS_PRESETS.front_desk).access);
      ui.holdScroll = true;
      render();
      return;
    }
    if (staffAct === 'staff-toggle') {
      var toggleDraft = staffDraft();
      toggleDraft.access = toggleDraft.access || {};
      toggleDraft.access[event.target.getAttribute('data-key')] = event.target.checked;
      ui.holdScroll = true;
      render();
      return;
    }
    if (staffAct === 'staff-school') {
      var schoolDraft = staffDraft();
      var schoolId = event.target.getAttribute('data-id');
      var picked = (schoolDraft.schools || []).slice();
      if (event.target.checked) { if (picked.indexOf(schoolId) < 0) picked.push(schoolId); }
      else picked = picked.filter(function (id) { return id !== schoolId; });
      schoolDraft.schools = picked;
      ui.holdScroll = true;
      render();
      return;
    }
    if (staffAct === 'staff-home') {
      staffDraft().homeSchool = event.target.value;
      return;
    }
    if (ui.tab === 'pos' && window.CrmPosDesk && window.CrmPosDesk.onInput(event)) {
      ui.holdScroll = true;
      render();
      return;
    }
    if (window.CrmPulse && window.CrmPulse.onChange(event, pulseCtx())) return;
    if (event.target.id === 'roster-move-target') { ui.rosterMoveTarget = event.target.value; ui.holdScroll = true; render(); return; }
    if (event.target.id === 'sch-program' && window.CrmScheduler && window.CrmScheduler.applyProgramDefault) {
      window.CrmScheduler.applyProgramDefault(schedCtx()); ui.holdScroll = true; render(); return;
    }
    if (event.target.id === 'cancel-date') { ui.cancelDate = event.target.value; ui.cancelPicks = {}; ui.holdScroll = true; render(); return; }
    if (event.target.id === 'cancel-reason') { ui.cancelReason = event.target.value; ui.holdScroll = true; render(); return; }
    if (event.target.id === 'cancel-reason-text') { ui.cancelReasonText = event.target.value; return; }
    if (event.target.id === 'copy-from') { ui.copyFrom = event.target.value; ui.holdScroll = true; render(); return; }
    if (event.target.id === 'copy-to') { ui.copyTo = event.target.value; ui.holdScroll = true; render(); return; }
    if (event.target.id === 'plan-cadence') { ui.planCadence = event.target.value; ui.holdScroll = true; render(); return; }
    if (event.target.id === 'cc-school') { ui.cardCampaignSchool = event.target.value; ui.cardCampaignLoaded = false; ui.cardCampaign = null; ui.holdScroll = true; render(); return; }
    if (event.target.getAttribute && event.target.getAttribute('data-act') === 'ct-field') { ui.contentForm[event.target.getAttribute('data-field')] = event.target.value; ui.holdScroll = true; render(); return; }
    var btAct = event.target.getAttribute && event.target.getAttribute('data-act');
    if (btAct === 'bt-field') { ui.btForm[event.target.getAttribute('data-field')] = event.target.value; ui.holdScroll = true; render(); return; }
    if ((btAct === 'pt-outcome' || btAct === 'pt-rank' || btAct === 'pt-tiger') && ui.btPromoteModel && window.CrmPromoteTesters) {
      if (btAct === 'pt-tiger') ui.btPromoteModel = window.CrmPromoteTesters.applyChange(ui.btPromoteModel, { type: 'tiger', value: event.target.checked });
      else if (btAct === 'pt-outcome') ui.btPromoteModel = window.CrmPromoteTesters.applyChange(ui.btPromoteModel, { type: 'outcome', memberId: event.target.getAttribute('data-id'), value: event.target.value });
      else ui.btPromoteModel = window.CrmPromoteTesters.applyChange(ui.btPromoteModel, { type: 'rank', memberId: event.target.getAttribute('data-id'), value: event.target.value });
      ui.holdScroll = true; render(); savePromoteDraft(); return;
    }
    if (btAct === 'js-note' && ui.btSheetModel && window.CrmJudgeSheet) {
      var noteId = event.target.getAttribute('data-id');
      ui.btSheetModel = window.CrmJudgeSheet.applyTap(ui.btSheetModel, { type: 'note', id: noteId, note: event.target.value });
      clearTimeout(ui.btNoteTimer);
      ui.btNoteTimer = setTimeout(function () {
        var noted = (ui.btSheetModel.sheet.roster || []).filter(function (item) { return item.id === noteId; })[0];
        saveJudgeTap('judge', noted);
      }, 400);
      return;
    }
    if (btAct === 'bt-rank') { btPatch(event.target.getAttribute('data-id'), { nextRank: event.target.value }); return; }
    if (btAct === 'bt-score') { btPatch(event.target.getAttribute('data-id'), { score: event.target.value === '' ? null : Number(event.target.value) }); return; }
    if (btAct === 'bt-paid') { btPatch(event.target.getAttribute('data-id'), { paid: event.target.checked }); return; }
    if (btAct === 'sn-field') { ui.senseiForm = ui.senseiForm || {}; ui.senseiForm[event.target.getAttribute('data-field')] = event.target.type === 'checkbox' ? event.target.checked : event.target.value; ui.holdScroll = true; render(); return; }
    if (event.target.id === 'sn-school') { ui.senseiSchool = event.target.value; ui.senseiResult = null; ui.senseiForm = null; ui.holdScroll = true; render(); return; }
    var rosterClass = event.target.classList;
    var rosterAct = rosterClass && rosterClass.contains('roster-lines-select') ? 'roster-page-size'
      : rosterClass && rosterClass.contains('roster-select-page') ? 'roster-select-page'
      : rosterClass && rosterClass.contains('roster-pick') ? 'roster-pick' : '';
    if (rosterAct && window.CrmSampleRoster && window.CrmSampleRoster.handle(rosterAct, event.target, ui)) {
      if (rosterAct !== 'roster-page-size') ui.holdScroll = true;
      var rosterId = event.target.getAttribute('data-id') || '';
      render();
      var rosterNext = null;
      if (rosterAct === 'roster-pick' && rosterId) rosterNext = document.querySelector('.roster-pick[data-id="' + rosterId.replace(/"/g, '') + '"]');
      else if (rosterAct === 'roster-select-page') rosterNext = document.querySelector('.roster-select-page');
      else {
        var tools = document.querySelector('#member-roster .roster-tools');
        if (tools && tools.scrollIntoView) tools.scrollIntoView({ block: 'nearest' });
        rosterNext = document.querySelector('#member-roster .roster-lines-select');
      }
      if (rosterNext && rosterNext.focus) rosterNext.focus({ preventScroll: rosterAct !== 'roster-page-size' });
      return;
    }
    if (window.CrmHousehold && event.target.closest && event.target.closest('#hh-card')) {
      window.CrmHousehold.changed(event.target, studioCtx());
      return;
    }
    if (event.target.id === 'tax-report-school') {
      ui.taxReportSchool = event.target.value || 'all';
      ui.taxReportKey = '';
      ui.holdScroll = true;
      render();
      return;
    }
    if (event.target.getAttribute('data-act') === 'pipe-move' && window.CrmGrowth) {
      window.CrmGrowth.move(event.target.getAttribute('data-id'), event.target.value, studioCtx());
      return;
    }
    if (event.target.id === 'event-rank-advancement' || event.target.id === 'event-tournament') {
      syncEventDraft();
      render();
      var toggles = document.getElementById('event-rank-toggles');
      if (toggles && toggles.scrollIntoView) toggles.scrollIntoView({ block: 'nearest' });
      return;
    }
    if (event.target.id === 'bb-mt-form' || event.target.id === 'bb-mt-weapons' || event.target.id === 'bb-mt-spar') {
      var formScore = Number((document.getElementById('bb-mt-form') || {}).value) || 0;
      var weaponScore = Number((document.getElementById('bb-mt-weapons') || {}).value) || 0;
      var sparScore = Number((document.getElementById('bb-mt-spar') || {}).value) || 0;
      var live = document.getElementById('bb-mt-live');
      if (live) live.textContent = 'This midterm totals ' + (formScore + weaponScore + sparScore) + ' of 10.';
      return;
    }
    if (event.target.id === 'private-lesson-classes') {
      store.privateLessonClasses = event.target.value;
      save();
      // Live mode: persist the credit through the gated backend, debounced so a
      // keystroke run is one PATCH. While RANK_EVENT_APPLY_ENABLED is off the
      // route returns disabled (503) and nothing is written — the card's note
      // already says the live edit is validated-only until then.
      if (uiLib.dataMode() === 'live' && uiLib.token()) {
        var value = event.target.value;
        if (ui._plTimer) clearTimeout(ui._plTimer);
        ui._plTimer = setTimeout(function () {
          uiLib.api('/v1/rank-events/private-lesson', { method: 'PATCH', body: { classesPerLesson: value } }).then(function (res) {
            if (res && res.ok && res.body && res.body.writeEnabled) toast('ok', 'Saved the private-lesson credit.');
          });
        }, 600);
      }
      return;
    }
    if (event.target.getAttribute && event.target.getAttribute('data-attend')) {
      readAttendance();
      var label = event.target.parentNode && event.target.parentNode.querySelector('.meta');
      if (label) {
        var text = label.textContent || '';
        label.textContent = text.replace(/Attended|Registered, not attended/, event.target.checked ? 'Attended' : 'Registered, not attended');
      }
      return;
    }
    if (event.target.name === 'event-all-schools') {
      captureEventEditorDraft();
      ui.eventAllSchools = event.target.value === 'all';
      render();
      return;
    }
    if (event.target.id === 'event-portal') {
      captureEventEditorDraft();
      ui.portalTouched = true;
      ui.eventPortal = !!event.target.checked;
      ui.eventName = (document.getElementById('event-name') || {}).value || ui.eventName;
      ui.eventLocation = (document.getElementById('event-location') || {}).value || ui.eventLocation;
      ui.eventType = (document.getElementById('event-type') || {}).value || ui.eventType;
      ui.eventDate = (document.getElementById('event-date') || {}).value || ui.eventDate;
      ui.eventTime = (document.getElementById('event-time') || {}).value || ui.eventTime;
      render();
      return;
    }
    if (event.target.id === 'event-location' || event.target.id === 'event-type' || event.target.id === 'event-date' || event.target.id === 'event-time') {
      var oldStart = ui.eventDate;
      captureEventEditorDraft();
      // A one-day event stays one day when its date moves.
      if (event.target.id === 'event-date' && ui.eventEndDate && ui.eventDate && (ui.eventEndDate === oldStart || ui.eventEndDate < ui.eventDate)) ui.eventEndDate = ui.eventDate;
      if (ui.eventCloses && ui.eventDate && ui.eventCloses < ui.eventDate && ui.eventEditor === 'new') ui.eventCloses = ui.eventDate;
      ui.eventLocation = (document.getElementById('event-location') || {}).value || ui.eventLocation;
      ui.eventType = (document.getElementById('event-type') || {}).value || ui.eventType;
      ui.eventDate = (document.getElementById('event-date') || {}).value || ui.eventDate;
      ui.eventTime = (document.getElementById('event-time') || {}).value || ui.eventTime;
      ui.eventName = (document.getElementById('event-name') || {}).value || '';
      if (event.target.id === 'event-location' || event.target.id === 'event-type') syncPortalDefault();
      render();
      return;
    }
    if (event.target.id === 'school-scope' || event.target.id === 'mc-school') {
      applyScope(event.target.value, false);
      return;
    }
    if (event.target.id === 'pipe-sort') {
      ui.pipeSort = event.target.value || '';
      ui.holdScroll = true;
      pullPipeline();
      return;
    }
    if (event.target.id === 'pipe-event') {
      ui.pipelineEventId = event.target.value || '';
      ui.pipelineLive = null;
      pullPipeline();
      render();
      return;
    }
    if (event.target.id === 'pipe-event-mode') {
      ui.pipelineEventMode = event.target.value || 'registered';
      ui.pipelineLive = null;
      pullPipeline();
      render();
      return;
    }
    if (event.target.id === 'aud-program') { ui.audProgram = event.target.value; ui.audPreview = null; ui.reviewPreview = null; render(); return; }
    if (event.target.id === 'aud-rank') { ui.audRank = event.target.value; ui.audPreview = null; ui.reviewPreview = null; render(); return; }
    if (event.target.id === 'pay-location') { ui.payLocation = event.target.value; render(); return; }
    if (event.target.classList && event.target.classList.contains('milestone-channel')) {
      var mcKey = event.target.getAttribute('data-key');
      var mcParts = mcKey.split('|');
      var mcCur = reviewMilestoneState(mcParts[0], mcParts[1]);
      ui.milestoneDraft[mcKey] = { enabled: mcCur.enabled, delayHours: mcCur.delayHours, channel: event.target.value };
      return;
    }
    if (event.target.id === 'inc-type') { incidentPicks(ui.drawer).type = event.target.value; return; }
    if (event.target.id === 'inc-severity') { incidentPicks(ui.drawer).severity = event.target.value; return; }
    if (event.target.id === 'inc-occurred') { incidentPicks(ui.drawer).occurred = event.target.value; return; }
    if (event.target.id === 'inc-guardian') { incidentPicks(ui.drawer).guardian = !!event.target.checked; return; }
    if (event.target.id === 'log-student') { ui.logStudent = event.target.value; return; }
    if (event.target.id === 'prod-staff') {
      var chosen = window.CrmProductivity && window.CrmProductivity.staffById(event.target.value);
      if (!chosen) return;
      var prod = ensureProductivity();
      prod.staffId = chosen.id;
      deskState().initials = chosen.initials;
      save();
      render();
      return;
    }
    if (event.target.id === 'qbo-from' || event.target.id === 'qbo-through') {
      ui.qboFrom = (document.getElementById('qbo-from') || {}).value || '';
      ui.qboThrough = (document.getElementById('qbo-through') || {}).value || '';
      ui.qboRemote = null;
      ui.qboLiveKey = '';
      ui.qboLiveError = '';
      render();
    }
  });
  document.addEventListener('keydown', function (event) {
    var key = event.key;
    var meta = event.metaKey || event.ctrlKey;
    var tag = event.target && event.target.tagName;
    var typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (event.target && event.target.isContentEditable);
    if (meta && (key === 'k' || key === 'K')) {
      event.preventDefault();
      ui.cmdOpen = !ui.cmdOpen;
      if (ui.cmdOpen) { openFind(); return; }
      render();
      return;
    }
    if (!ui.cmdOpen && !typing && key === '/') {
      event.preventDefault();
      openFind();
      return;
    }
    if (!ui.cmdOpen && !ui.composeOpen && !typing && (key === 'c' || key === 'C') && !meta) {
      event.preventDefault();
      openQuickCompose();
      return;
    }
    if (ui.composeLinkOpen && key === 'Escape') {
      event.preventDefault();
      ui.composeLinkOpen = false;
      render();
      return;
    }
    if (ui.eventMsg && ui.eventMsg.open && !ui.composeOpen && key === 'Escape') {
      event.preventDefault();
      window.CrmEventMessages.handle('em-close', event.target, eventMessagesCtx());
      return;
    }
    if (ui.composeOpen && key === 'Escape') {
      event.preventDefault();
      closeQuickCompose();
      return;
    }
    if (!ui.cmdOpen) return;
    if (key === 'Escape') { event.preventDefault(); ui.cmdOpen = false; render(); return; }
    var results = cmdResults();
    if (key === 'ArrowDown') {
      event.preventDefault();
      ui.cmdActive = Math.min(results.length - 1, ui.cmdActive + 1);
      ui.holdScroll = true;
      render();
      seeActive();
      return;
    }
    if (key === 'ArrowUp') {
      event.preventDefault();
      ui.cmdActive = Math.max(0, ui.cmdActive - 1);
      ui.holdScroll = true;
      render();
      seeActive();
      return;
    }
    if (key === 'Enter' && results.length) {
      event.preventDefault();
      var picked = results[ui.cmdActive] || results[0];
      if (picked.kind === 'more') showAllFound();
      else if (picked.kind === 'lead') goLead(picked.id);
      else if (picked.kind === 'member') goMember(picked.id);
      else if (picked.kind === 'clock') goClock();
      else if (picked.kind === 'staffsched') goStaffSchedule();
      else if (picked.kind === 'gnkid') goFound(picked.id);
      else goPage(picked);
    }
  });
  window.addEventListener('hashchange', function () {
    // popstate has already shown this one.
    if (nav.skipHash === location.hash) { nav.skipHash = null; return; }
    // An entry that Both or the LVLUP side wrote is not opened on the Go Ninja side: only its address is.
    var entry = sideSteps() ? null : ownEntry(history.state);
    if (entry || LAYER_HASH.test(location.hash)) { showEntry(entry || readAddress(location.hash)); return; }
    showPage(location.hash);
    render();
  });
  /** Turns an address into the page it names. It draws the page, and changes nothing else. */
  function showPage(hash) {
    nav.page = hash;
    var opened = profileBoot();
    if (opened) {
      ui.tab = 'people';
      ui.peopleView = 'members';
      ui.profileScreen = opened;
      ui.drawer = '';
      ui.profileDraft = null;
      ui.profileContacts = null;
      ui.profileError = '';
      ui.profileConfirm = '';
      render();
      return;
    }
    if (openSettingsHash(hash)) {
      render();
      return;
    }
    if (stageOf(hash)) {
      ui.profileScreen = '';
      ui.tab = 'people';
      ui.peopleView = 'pipeline';
      ui.pipelineBucket = stageOf(hash);
      ui.drawer = '';
      ui.moreOpen = false;
      ui.pipelineLive = null;
      pullPipeline();
      render();
      return;
    }
    // "#academy" is also an old Members view. A live page opens the Movement Academy page, as a first load
    // does, so Back from a class list comes back to the classes. The sample page has no sides and keeps the old view.
    if (openNinjaHash(hash)) { render(); return; }
    if (hash === '#camp' || hash === '#academy' || hash === '#members' || hash === '#legacy' || hash === '#cancels' || hash === '#ads' || PEOPLE_HASH[hash]) {
      ui.profileScreen = '';
      ui.tab = 'people';
      ui.peopleView = PEOPLE_HASH[hash] || hash.slice(1);
      ui.drawer = '';
      if (hash === '#ads') pullAds();
      render();
      return;
    }
    if (hash === '#shift' || hash === '#tasks') {
      ui.tab = 'shift';
      ui.todayView = 'desk';
      render();
      return;
    }
    if (hash.indexOf('#members/') === 0) { ui.tab = 'people'; ui.peopleView = 'members'; ui.moreOpen = false; render(); return; }
    if (hash === '#families-to-group') { ui.tab = 'family-groups'; ui.moreOpen = false; if (window.CrmFamilyGroups) window.CrmFamilyGroups.pull(familyGroupsCtx(), true); render(); return; }
    if (hash === '#radar' || hash === '#retention') {
      ui.tab = 'radar';
      ui.moreOpen = false;
      if (window.CrmRetentionRadar) window.CrmRetentionRadar.pull(radarCtx());
      render();
      return;
    }
    if (hash === '#family-requests') { ui.tab = 'family-requests'; ui.moreOpen = false; if (window.CrmFamilyRequests) window.CrmFamilyRequests.pull(familyCtx()); render(); return; }
    if (hash === '#referrals') { ui.tab = 'referrals'; ui.moreOpen = false; if (window.CrmReferrals) window.CrmReferrals.pull(true); render(); return; }
    if (hash === '#prices') { ui.tab = 'prices'; ui.moreOpen = false; render(); return; }
    if (hash === '#badges') { ui.tab = 'badges'; ui.moreOpen = false; render(); return; }
    if (hash === '#lifelinks') { ui.tab = 'lifelinks'; ui.moreOpen = false; if (lifeLinksOn()) window.CrmLifeLinks.pull(priceCtx(), true); render(); return; }
    if (hash === '#private-lessons') { ui.tab = 'private-lessons'; ui.moreOpen = false; pullPrivateLessons(); render(); return; }
    if (hash === '#parties') { ui.tab = 'today'; ui.partyScreen = 'list'; if (partyDesk()) openPartyBoard(); render(); return; }
    if (shiftDesk() && shiftDesk().owns(hash.slice(1))) { ui.tab = hash.slice(1); ui.moreOpen = false; ui.drawer = ''; render(); return; }
    if (liveDesk() && hash === '#staff') { ui.tab = 'staff'; ui.moreOpen = false; ui.drawer = ''; render(); return; }
    if (hash === '#schedule') { ui.tab = 'schedule'; ui.moreOpen = false; render(); return; }
    if (hash === '#events') { ui.tab = 'events'; ui.moreOpen = false; render(); return; }
    if (hash === '#inbox' || hash === '#messages' || hash === '#compose' || hash === '#audience' || hash === '#messages-history' || hash === '#messages-system' || hash === '#newsletters') {
      ui.tab = 'inbox';
      ui.moreOpen = false;
      if (hash === '#inbox') ui.inboxView = 'family';
      else if (hash === '#messages-history') ui.inboxView = 'history';
      else if (hash === '#messages-system') ui.inboxView = 'system';
      else if (hash === '#newsletters') ui.inboxView = 'newsletters';
      else ui.inboxView = 'compose';
      pullInbox();
      render();
      return;
    }
    if (hash === '#sales-tax' || hash === '#doing') { ui.tab = 'money'; ui.moneyView = hash === '#doing' ? 'doing' : 'tax'; ui.moreOpen = false; render(); return; }
    if (hash === '#billing' || hash === '#money' || hash === '#transactions' || hash === '#transactions-refund') {
      ui.tab = 'money';
      ui.moneyView = hash === '#transactions' || hash === '#transactions-refund' ? 'transactions' : 'billing';
      ui.moreOpen = false;
      render();
      return;
    }
    if (hash === '#billing-run') {
      ui.tab = 'money';
      ui.moneyView = 'run';
      if (window.CrmBillingRun) window.CrmBillingRun.reload();
      if (window.CrmSplitUnpaid) window.CrmSplitUnpaid.reload();
      ui.moreOpen = false;
      render();
      return;
    }
    if (hash === '#today') {
      ui.partyScreen = '';
      ui.tab = 'today';
      ui.todayView = 'desk';
      render();
      return;
    }
    if (window.CrmPosDesk && window.CrmPosDesk.ownsHash(hash)) {
      window.CrmPosDesk.openHash(hash);
      ui.tab = 'pos';
      ui.moreOpen = false;
      render();
      return;
    }
    if (hash === '#memberships' && membershipsDesk()) {
      ui.tab = 'memberships';
      ui.drawer = '';
      ui.moreOpen = false;
      membershipsDesk().open(ui);
      render();
      return;
    }
    if (hash === '#waivers') {
      ui.tab = 'waivers';
      ui.waiverScreen = '';
      ui.moreOpen = false;
      render();
      return;
    }
    if (window.CrmFloorDesk && window.CrmFloorDesk.ownsHash(hash)) {
      window.CrmFloorDesk.openHash(hash);
      if (window.CrmFailedDesk) window.CrmFailedDesk.reload();
      if (window.CrmSplitUnpaid) window.CrmSplitUnpaid.reload();
      ui.tab = 'floor';
      ui.moreOpen = false;
      render();
      return;
    }
    if (window.CrmPulse && window.CrmPulse.ownsHash(hash)) {
      window.CrmPulse.openHash(hash);
      ui.tab = 'pulse';
      ui.moreOpen = false;
      render();
      return;
    }
    if (hash === '#lobby') {
      ui.tab = 'today';
      ui.todayView = 'desk';
      render();
    }
  }
  // Another tab saved something. Take it, but keep the school this tab is on.
  window.addEventListener('storage', function () {
    var scope = store.schoolScope;
    var school = store.staffSchool;
    store = uiLib.load();
    store.schoolScope = scope;
    store.staffSchool = school;
    render();
  });
  var layoutTick = 0;
  window.addEventListener('resize', function () {
    clearTimeout(layoutTick);
    layoutTick = setTimeout(function () { render(); }, 120);
  });
  setInterval(function () {
    var el = document.getElementById('shift-elapsed');
    var punch = store.desk && store.desk.punch;
    if (!el || !punch || punch.outAt) return;
    el.textContent = formatElapsed(elapsedMs(punch, Date.now()));
  }, 1000);
  setInterval(function () {
    if (center() && !document.hidden && (sideNow() === 'both' || !window.CrmSide.waiting())) center().poll(centerCtx());
  }, 45000);
  setInterval(gnRefresh, 30000);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) gnRefresh(true); });
  setInterval(keepTodayFresh, 60000);
  // A link to a student, a class or an event, or a reload while one was open. It loads after sign-in.
  var bootEntry = ownEntry(history.state) || (LAYER_HASH.test(location.hash) ? readAddress(location.hash) : null);
  if (bootEntry && bootEntry.layers.length) {
    showPage(bootEntry.page);
    openLayers(bootEntry.layers);
  }
  // A family can book, move, or cancel while Today is open. Nothing is redrawn unless it changed.
  setInterval(function () {
    if (window.CrmFirstClass && liveSignedIn() && ui.tab === 'today' && sideNow() !== 'goninja' && !document.hidden) window.CrmFirstClass.poll(firstCtx());
    if (window.CrmWebAsks && ui.tab === 'today' && !document.hidden) window.CrmWebAsks.poll(webCtx());
    if (window.CrmMemberAutomations && liveSignedIn() && ui.tab === 'today' && sideNow() !== 'goninja' && !document.hidden) window.CrmMemberAutomations.loadTasks(firstCtx());
  }, 90000);
  var bootSignedIn = liveSignedIn();
  if (uiLib.dataMode() === 'live') pullLive();
  render();
  if (liveDesk() && window.CrmGoogleSignIn && typeof window.CrmGoogleSignIn.restore === 'function') {
    window.CrmGoogleSignIn.restore(function (kind, message) {
      if (kind !== 'token') return;
      uiLib.setDataMode('live');
      uiLib.applyFirebaseIdToken(message, function (tone) {
        // The page already loaded with this sign-in. Ask again only if that load was refused.
        if (tone === 'ok' && (!bootSignedIn || ui.liveMembersState === 'error' || ui.crmTodayError)) pullLive();
        render();
      });
    });
  }
})();
