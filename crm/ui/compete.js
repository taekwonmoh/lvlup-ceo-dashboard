// Compete — the member app's tournament hub. Mirrors the LVLUP members-site
// Current Members / Athlete Development content: the tournament pathway, how
// tournaments are ranked, how AD members look up their ATA points, and the
// canonical resource links (Competition Handbook + ATA Martial Arts).
(function (root) {
  'use strict';

  // Canonical links — kept in sync with lvlupma.com members.html.
  var HANDBOOK_URL = 'https://www.canva.com/design/DAFmZ4gb4ec/CClCrd_IkJN-FirI5K6I7Q/view';
  var ATA_HOME = 'https://www.atamartialarts.com';
  var ATA_STANDINGS = 'https://atamartialarts.com/events/tournament-standings/';

  function esc0(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  // An Athlete Development or Legacy member is on the competition pathway.
  function isAthleteDev(who) {
    if (!who || who.role === 'parent') return false;
    var p = String(who.plan || '') + ' ' + String(who.planId || '') + ' ' + String(who.program || '');
    return /adp|athlete|development|legacy/i.test(p);
  }

  function linkCard(href, icon, title, sub, esc) {
    return '<a class="compete-link" href="' + esc(href) + '" target="_blank" rel="noopener">' +
      '<span class="compete-link-ico" aria-hidden="true">' + icon + '</span>' +
      '<span class="compete-link-body"><strong>' + esc(title) + '</strong><span class="meta">' + esc(sub) + '</span></span>' +
      '<span class="compete-link-go" aria-hidden="true">↗</span></a>';
  }

  function tournamentCard(ev, ctx) {
    var esc = ctx.esc;
    var when = ctx.prettyDate ? ctx.prettyDate(ev.date) : ev.date;
    var where = ctx.schoolName ? ctx.schoolName(ev.locationId) : ev.locationId;
    return '<button type="button" class="card compete-tourney" data-act="event-open" data-id="' + esc(ev.id) + '">' +
      '<strong>' + esc(ev.title) + '</strong>' +
      '<span class="meta">' + esc(when + ' · ' + where) + '</span>' +
      '<span class="compete-tourney-go">See details &amp; register in Events →</span></button>';
  }

  function screen(ctx) {
    ctx = ctx || {};
    var esc = ctx.esc || esc0;
    var who = ctx.who || {};
    var ad = isAthleteDev(who);
    var tours = ctx.tournaments || [];

    var head = '<h1>Compete</h1><p class="lede">Tournaments are always optional — and one of the fastest ways students grow. Here’s what’s coming up and how it works.</p>';

    // Pathway intro (mirrors the AD program copy on the members site).
    var pathway = '<div class="card compete-hero">' +
      '<div class="compete-kicker">Athlete Development · Tournament Pathway</div>' +
      '<p>Athlete Development is your pathway to the competition floor. AD unlocks the ability to compete and earn <strong>ATA District, State, and World Champion titles</strong>, plus exclusive XMA and Combat Weapons Sparring classes.</p>' +
      (ad
        ? '<p class="meta">You’re on the pathway. Scroll down to look up your current ATA points.</p>'
        : '<button type="button" class="big primary" data-act="tab" data-tab="upgrade">See Athlete Development →</button>') +
      '</div>';

    // Upcoming tournaments.
    var tourList = tours.length
      ? tours.map(function (ev) { return tournamentCard(ev, { esc: esc, prettyDate: ctx.prettyDate, schoolName: ctx.schoolName }); }).join('')
      : '<p class="quiet">No tournaments are posted right now. New dates show up here and in the Events tab.</p>';
    var tournaments = '<h2>Upcoming tournaments</h2><div class="stack">' + tourList + '</div>';

    // Education: how tournaments are ranked.
    var how = '<h2>How tournaments work</h2>' +
      '<div class="card compete-how">' +
      '<div class="compete-tier"><span class="compete-tier-tag">C</span><div><strong>In-school showcases</strong><span class="meta">Low-pressure, run right at your school. The best place to try competing for the first time.</span></div></div>' +
      '<div class="compete-tier"><span class="compete-tier-tag">A–B</span><div><strong>Regional tournaments</strong><span class="meta">Ranked events against other schools in the district and state. Points count toward standings.</span></div></div>' +
      '<div class="compete-tier"><span class="compete-tier-tag">AA–AAA</span><div><strong>National &amp; World</strong><span class="meta">The ATA Nationals and World Championships. The top of the pathway.</span></div></div>' +
      '<p class="meta">Competing is always optional, but highly encouraged — it builds confidence, focus, and grit. Talk to your instructor about which event fits where you are.</p>' +
      '</div>';

    // ATA points lookup — the instructions the user asked for.
    var points = '<h2>Look up your ATA points</h2>' +
      '<div class="card compete-points' + (ad ? '' : ' muted') + '">' +
      '<p class="compete-points-intro">' + (ad
        ? 'Athlete Development members earn points at every sanctioned tournament. Here’s how to check yours:'
        : 'This is for Athlete Development members. Once you’re on the pathway, you’ll check your points like this:') + '</p>' +
      '<ol class="compete-steps">' +
      '<li>Go to <strong>atamartialarts.com</strong> and sign in with your ATA account (set up when you joined Athlete Development).</li>' +
      '<li>Open <strong>Tournament Standings</strong>, then choose your region (district or state).</li>' +
      '<li>Pick your <strong>age division and rank</strong>, then find your name to see your current points and ranking.</li>' +
      '</ol>' +
      '<p class="meta">Standings update after each sanctioned tournament. Ask your instructor if you’re not sure which division you’re in.</p>' +
      linkCard(ATA_STANDINGS, '🏅', 'Open ATA Champ Standings', 'Tournament rankings & points', esc) +
      '</div>';

    // Resources.
    var resources = '<h2>Resources</h2><div class="stack">' +
      linkCard(HANDBOOK_URL, '🏆', 'Competition Handbook', 'Tournament rules & prep guide', esc) +
      linkCard(ATA_HOME, '🔗', 'ATA Martial Arts', 'atamartialarts.com', esc) +
      '</div>';

    return head + pathway + tournaments + how + points + resources;
  }

  // A compact entry card for the Progress tab.
  function entryCard(who, esc) {
    esc = esc || esc0;
    var ad = isAthleteDev(who);
    return '<button type="button" class="card compete-entry" data-act="tab" data-tab="compete">' +
      '<span class="compete-entry-ico" aria-hidden="true">🏆</span>' +
      '<span class="compete-entry-body"><strong>Compete</strong><span class="meta">' +
      (ad ? 'Upcoming tournaments, your ATA points, and the handbook.' : 'Tournaments, the pathway, and the Competition Handbook.') +
      '</span></span><span class="compete-entry-go" aria-hidden="true">→</span></button>';
  }

  root.CrmCompete = {
    screen: screen,
    entryCard: entryCard,
    isAthleteDev: isAthleteDev,
    HANDBOOK_URL: HANDBOOK_URL,
    ATA_HOME: ATA_HOME,
    ATA_STANDINGS: ATA_STANDINGS,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
