/**
 * Every automatic message to a member's family, word for word. Nothing here reads a database
 * or sends anything.
 *
 * The text and the email page come from the same lines, so the owner page, the file the owner
 * approves, and the real email cannot say different things. A price is never written here: the
 * plan message gets this school's prices from the Memberships page on the day it goes.
 */
import { createHash } from 'node:crypto';
import { FIRST_CLASS_PLACES } from './first-class.ts';
import type { FirstClassSchool } from './first-class-titles.ts';

export const TRACKS = ['beginners', 'tigers', 'mini_tigers', 'adult', 'fitboxing'] as const;
export type Track = (typeof TRACKS)[number];
export const TRACK_NAMES: Record<Track, string> = { beginners: 'Beginners', tigers: 'Tigers', mini_tigers: 'Mini Tigers', adult: 'Adult', fitboxing: 'Fitboxing' };

export const GROUPS = ['welcome', 'checkins', 'question', 'milestones', 'gear', 'upgrades'] as const;
export type Group = (typeof GROUPS)[number];
export const GROUP_NAMES: Record<Group, string> = {
  welcome: 'Welcome', checkins: 'Check-ins', question: 'How is it going?', milestones: 'Class milestones', gear: 'Sparring gear', upgrades: 'Upgrades',
};

export type Prices = { four: number; six: number; year: number };
export type Reader = {
  school: FirstClassSchool;
  /** The parent, or the student when they are the adult in class. */
  parent: string;
  /** "Mia", or "Mia and Leo" when one message is about both. */
  name: string;
  many?: boolean;
  /** The student reads it. */
  adult: boolean;
  track: Track;
  /** Classes a week on their plan. null: no limit. undefined: not known, so no number is written. */
  week?: number | null;
  /** Classes since they joined. */
  classes: number;
  /** Classes in the last 30 days. */
  recent?: number;
  prices?: Prices;
  /** The sparring gear item in the Pro Shop, when one is for sale. */
  gear?: string;
  /** On the Tiger Leaders team. Tigers do not spar. Tiger Leaders do, so only they read about sparring gear. */
  leaders?: boolean;
  answer?: (value: Answer) => string;
};
export const ANSWERS = ['great', 'okay', 'not_great'] as const;
export type Answer = (typeof ANSWERS)[number];
export const ANSWER_NAMES: Record<Answer, string> = { great: 'Great', okay: 'Okay', not_great: 'Not so good' };

type Block = string | { list: string[] } | { button: [string, string] };
export type Mail = { subject: string; blocks: Block[] };

const SITE = 'https://lvlupma.com';
export const MEMBER_PAGE = `${SITE}/members`;
const CLASSES = `${MEMBER_PAGE}#classes`;
const SHOP = `${MEMBER_PAGE}#shop`;
const friendUrl = (school: FirstClassSchool) => `${SITE}/book?location=${FIRST_CLASS_PLACES[school].join}`;
const place = (p: Reader) => `LVLUP ${FIRST_CLASS_PLACES[p.school].name}`;
const hey = (p: Reader) => `Hey ${p.adult ? p.name : p.parent},`;
const verb = (p: Reader, one: string, more: string) => (p.many ? more : one);
/** "$1,310.40", and "$224" when there are no cents. */
export const dollars = (cents: number) => `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: cents % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;
const book = (p: Reader) => p.week === 1 ? 'one class for this week' : p.week === 2 ? 'two classes for this week, any two you choose' : 'your classes for this week';
/** Fitboxing has no belts, no bow, and no mat talk, also when somebody else pays and reads it. */
const boxing = (p: Reader) => p.track === 'fitboxing';
const taekwondo = (p: Reader) => p.track !== 'fitboxing' && p.track !== 'mini_tigers';
/** The tracks on the Taekwondo belt ladder (White, Orange, Yellow, Camo ...). Tigers have their own ladder, so no belt is named to them. */
const mainLadder = (p: Reader) => p.track === 'beginners' || p.track === 'adult';

// --- the new member path ------------------------------------------------------------------

function welcome(p: Reader): Mail {
  const notice: Record<Track, string> = {
    mini_tigers: "Mini Tigers is about listening, confidence, and a first taste of structure. Some little ones need a few classes to feel at home on the mat. That's completely normal.",
    tigers: 'What Tigers families notice first: more focus, more "yes sir" and "yes ma\'am," and a kid who is proud of what they did.',
    beginners: 'What families notice first: more discipline, better fitness, and goals that are their own.',
    adult: "What adults notice first: more energy, less stress, and a skill that's yours.",
    fitboxing: "What members notice first: more energy, better sleep, and a workout that doesn't feel like a chore.",
  };
  const home: Partial<Record<Track, string>> = {
    mini_tigers: "At home, try: practice a big bow and a smile together. That's how every class starts.",
    tigers: `At home, try: ask ${p.name} which belt color they want to earn first.`,
    beginners: `At home, try: ask ${p.name} what they want to be able to do in 90 days. Write it down.`,
  };
  return {
    subject: p.adult ? "You're officially part of the LVLUP family" : `${p.name} ${verb(p, 'is', 'are')} officially part of the LVLUP family`,
    blocks: [
      hey(p),
      p.adult ? `It's official: you're part of ${place(p)}. Glad you're here.` : `It's official: ${p.name} ${verb(p, 'is', 'are')} part of ${place(p)}. We're fired up to have them ${boxing(p) ? 'in class' : 'on the mat'}.`,
      { button: ['Watch our welcome video', `${SITE}/watch?v=welcome`] },
      'Three things to do this week:',
      { list: [
        `Open your member page on your phone: ${MEMBER_PAGE}. Sign in with the email this message came to, and add the page to your home screen.`,
        `Book ${book(p)}. You can change days any time.`,
        p.track === 'fitboxing' ? 'Gloves and wraps: ask a coach at your next class.' : p.adult ? "Uniform: we'll check your size at your next class and tell you when it is ready." : `Uniform: we'll check ${p.name}'s ${verb(p, 'size', 'sizes')} at the next class and tell you when ${verb(p, 'it is', 'they are')} ready.`,
      ] },
      notice[p.track],
      ...(home[p.track] && !p.adult ? [home[p.track] as string] : []),
      `Good to know: each student can have one membership hold a year, from 1 month up to 10 weeks. Ask at least 7 days before it starts. Leaving takes 30 days' notice. You can do both here: ${SITE}/hold-cancel`,
      'Questions? Just reply to this email.',
    ],
  };
}

function bookNext(p: Reader): Mail {
  return {
    subject: p.adult ? 'Book your next class (30 seconds)' : `Book ${p.name}'s next class (30 seconds)`,
    blocks: [hey(p), `The first week has one job: get ${p.adult ? 'your' : `${p.name}'s`} classes on the calendar.`, { button: ['Book a class', CLASSES] }, "Can't find a time that works? Reply, and we'll find one with you."],
  };
}
const bookNextText = (p: Reader) => `Hi ${p.adult ? p.name : p.parent}! Next step: book ${p.adult ? 'your' : `${p.name}'s`} classes for this week at ${CLASSES} - Team LVLUP`;

const WEAR = 'What to wear: a white ATA or black LVLUP uniform with belt. On Fridays and Saturdays, and from May through September, an LVLUP T-shirt with uniform pants and belt works too.';

function guide(p: Reader): Mail {
  if (p.track === 'fitboxing') {
    return { subject: 'How Fitboxing class works', blocks: [hey(p), 'A quick guide to your first weeks:', { list: [
      'Class runs in rounds: warm-up, combos on the bag, a finisher, stretch.', 'Coaches call the combos. If you lose the count, keep moving and jump back in.', 'Go at your own pace. Some soreness is normal. Drink water and rest.',
    ] }, "What coaches look for: you showed up, and you kept moving. That's it."] };
  }
  if (p.track === 'mini_tigers') {
    return { subject: 'Saying goodbye at the edge of the mat', blocks: [hey(p), "For a lot of families, the hardest part of Mini Tigers is the first goodbye. Here's what works:", { list: [
      'Keep it short and happy. A hug, "Have fun, I\'ll be right here," and step back.', 'Say goodbye at the edge of the mat, not halfway in. Our instructors take it from there.',
      `If ${p.name} ${verb(p, 'cries', 'cry')}: that's normal at this age. Stay where they can see you, and let the instructor bring them back in.`, "Don't sneak away. Little ones trust the mat faster when they know you're there.",
    ] }, 'What class looks like: we bow in, play games that teach listening and balance, and bow out. Instructors look for listening and joining in, not perfect technique.', 'At home, try: practice your goodbye before class, with a big bow and a smile.'] };
  }
  if (p.adult) {
    return { subject: 'How class works, and what instructors look for', blocks: [hey(p), 'A quick guide, so class feels familiar fast:', { list: [
      "We bow in and bow out. It's respect for the room and the people in it.", 'Warm-up, technique, then drills or pad work. Go at your own pace.', 'Students answer instructors with "yes sir" or "yes ma\'am." It feels odd for a day, then it doesn\'t.',
    ] }, 'What instructors look for: you listen, you try, and you respect your partner. Nobody expects flexibility or power in the first month.', WEAR] };
  }
  const older = p.track === 'beginners';
  return { subject: `What happens in ${p.name}'s class, and what instructors look for`, blocks: [hey(p), `Here's what a ${older ? 'Beginners' : 'Tigers'} class looks like, so you know what you're watching:`, { list: [
    'We bow in. Every class starts and ends with a bow. It means "I\'m ready" and "thank you."', 'Warm-up, skills, then a drill or a game. Short blocks, lots of energy.', '"Yes sir" and "yes ma\'am." Students answer instructors this way. It sounds small, and it carries home fast.', 'Everyone trains the whole class. No sidelines.',
  ] }, 'What instructors look for is not who kicks highest:', { list: ['Listening the first time', "Trying, even when it's hard", 'Respect for partners'] }, "That's what earns stripes.", WEAR,
  older ? `At home, try: ask ${p.name} to teach you one move from class.` : `At home, try: ask ${p.name} to show you how we bow in, then bow back.`] };
}

function belts(p: Reader): Mail {
  if (p.track === 'fitboxing') return { subject: 'No belts here. Just streaks.', blocks: [hey(p), "Fitboxing doesn't do belts. We count classes. Hit 10, 25, and 50, and we'll celebrate each one with you.", 'Want to see your progress? Ask a coach for a quick check now. Then do it again in a month and compare.'] };
  if (p.track === 'mini_tigers') {
    return { subject: 'How Mini Tigers earn stripes', blocks: [hey(p), 'Mini Tigers earn stripes for the things that matter most at this age: listening, trying, and joining in.', { list: ['Mini Tigers do not take belt tests. Their new belt comes on their 9th class.', `See every class and belt on your member page: ${MEMBER_PAGE}`] },
      `At home, try: when ${p.name} ${verb(p, 'listens', 'listen')} the first time, call it out. "That's a Mini Tiger move!"`] };
  }
  const own = p.adult ? 'your' : 'their';
  return { subject: p.adult ? 'How the belt system works' : `How ${p.name} ${verb(p, 'earns', 'earn')} stripes and belts`, blocks: [hey(p), 'The short version:', { list: [
    `Clips: every class earns a black clip on ${own} belt. Four clips, and ${p.adult ? "you're" : "they're"} ready to earn a stripe.`, `Stripes: each cycle, ${p.adult ? 'you work' : 'students work'} toward a red, a white, and a blue stripe.`,
    `Belt tests: with all three stripes in the same cycle, ${p.adult ? 'you' : 'they'} can test at the end of it.`, "Time: it's normal to train one or two full cycles before the first new belt.", `Practice: your member page has this cycle's stripe material on video: ${MEMBER_PAGE}`,
  ] }, p.adult ? "The belt isn't the point. It's proof you kept showing up." : `At home, try: ask ${p.name} how many clips they have so far.`] };
}

function tip(p: Reader): Mail {
  const say: Record<Track, [string, string]> = {
    mini_tigers: ['A listening game for home', `Play "Instructor Says" for 2 minutes. You're the instructor. ${p.name} only ${verb(p, 'moves', 'move')} when you say "Instructor says." Little ones love being caught listening.`],
    tigers: ['A 2-minute focus game', `Play "Statue" for 2 minutes. ${p.name} ${verb(p, 'stands', 'stand')} in ready stance, eyes on you, and ${verb(p, 'stays', 'stay')} still while you try to make them laugh. It's the same focus that earns stripes.`],
    beginners: ['5 minutes at home = faster stripes', `Have ${p.name} run a drill from class for 5 minutes, then teach it to you. Teaching it locks it in.`],
    adult: ['A 5-minute training tip', 'Five minutes of stretching on your days off makes class feel easier fast. Ask your instructor which stretch helps you most.'],
    fitboxing: ['One combo to practice at home', 'Shadowbox your favorite combo from class for 3 rounds of 1 minute on a day off. No bag needed.'],
  };
  return { subject: say[p.track][0], blocks: [hey(p), say[p.track][1]] };
}

// --- check-ins ---------------------------------------------------------------------------

/** Enough classes in this many weeks to call it a good start. */
export const goodStart = (week: number | null | undefined, weeks: number) => (week === 1 ? Math.min(weeks, 3) : weeks === 1 ? 2 : weeks === 2 ? 3 : 4);

function week1(p: Reader): Mail {
  const next = { button: ['Book next week', CLASSES] as [string, string] };
  if (p.classes >= goodStart(p.week, 1)) {
    return { subject: 'Week 1 done!', blocks: [hey(p), p.adult ? "Week 1: done. That's the habit that matters most." : p.track === 'mini_tigers' ? `Week 1: done! The big win this week isn't technique. It's ${p.name} walking in and joining in.` : boxing(p) ? `Week 1: done. ${p.name} showed up, and that's the habit that matters most.` : `Week 1: done. ${p.name} showed up, and that's exactly the habit that turns into a black belt.`,
      'Keep it going and book next week now.', next, 'How did the first week feel? Just reply.'] };
  }
  return { subject: 'How did the first week go?', blocks: [hey(p), `Everything okay? The first week is the busy one. ${p.adult ? 'You are' : `${p.name} ${verb(p, 'is', 'are')}`} not behind.`, next, "If something got in the way, reply and tell us. We'll help."] };
}
const week1Text = (p: Reader) => `Hi ${p.adult ? p.name : p.parent}, everything okay${p.adult ? '' : ` with ${p.name}`}? You can book this week's classes at ${CLASSES} or just reply and we'll help. - Team LVLUP`;

function week2(p: Reader): Mail {
  const learning: Record<Track, string> = {
    mini_tigers: 'Two weeks in! Right now Mini Tigers are working on listening, taking turns, and joining every game. Technique comes later.',
    tigers: `Two weeks in! In class right now, ${p.name} ${verb(p, 'is', 'are')} working on stance, the first kicks, and the habits that earn stripes: listening the first time, and trying when it's hard.`,
    beginners: `Two weeks in! In class right now, ${p.name} ${verb(p, 'is', 'are')} working on stance, the first kicks, and the habits that earn stripes: listening the first time, and trying when it's hard.`,
    adult: "Two weeks in. Right now you're building stance, basic strikes, and the conditioning that makes class feel easier.",
    fitboxing: 'Two weeks in. The combos should be starting to stick. Keep coming, and the jump in fitness comes fast.',
  };
  return { subject: p.adult ? 'Two weeks in' : `Two weeks in: what ${p.name} ${verb(p, 'is', 'are')} learning`, blocks: [hey(p), learning[p.track], ...(p.adult ? [] : [`At home, try: ask ${p.name} to teach you the newest thing they learned.`]), 'Anything we should know? Just reply.'] };
}

function month1(p: Reader): Mail {
  const pace = p.week === undefined ? 'Regular classes from here get' : `${p.week === 1 ? 'One class' : 'Two classes'} a week from here gets`;
  const who = p.adult ? 'you' : p.name;
  return { subject: p.adult ? 'One month in' : `One month in! Here's where ${p.name} ${verb(p, 'is', 'are')}`, blocks: [hey(p),
    p.classes < goodStart(p.week, 4) ? `One month of LVLUP! Life gets busy. ${pace} ${who} right on track.`
      : p.many ? `One month of LVLUP, and ${who} keep coming to class. That's real work.` : `One month of LVLUP, and ${p.classes} classes for ${who}. That's real work.`,
    { button: ['See classes and progress', MEMBER_PAGE] },
    // Tigers do not spar, so nothing about sparring gear is said to them. Tiger Leaders do, and keep their sentence.
    ...(taekwondo(p) ? [`Coming up, so nothing surprises you: each cycle has weapons work, and the weapons come from our Pro Shop.${mainLadder(p) ? ` Sparring starts at Camo Belt, and ${p.adult ? 'you need' : 'students need'} ATA-approved safety gear for it. Yellow Belt is the time to get sized and order. The front desk helps with sizes.` : p.leaders ? ' When sparring starts, students need ATA-approved safety gear. The front desk helps with sizes.' : ''}`] : []),
    p.adult ? 'How do you feel compared with day one? Reply and tell us.' : `How ${verb(p, 'is', 'are')} ${p.name} doing? What do they talk about after class? Reply and tell us.`] };
}

/** They came few times lately. No thanks for coming, and nothing about how far they are. */
const fewLately = (p: Reader) => (p.recent ?? p.classes) < goodStart(p.week, 4);
function quiet(p: Reader, months: string): Mail {
  const who = p.adult ? 'you' : p.name;
  return { subject: `We'd love to see ${who} in class`, blocks: [hey(p),
    `It has been ${months} since ${who} started at ${place(p)}. Life gets busy, and that's okay. ${p.adult ? 'You' : p.name} can pick it up again at any class.`,
    { button: ['Book a class', CLASSES] },
    'Is something in the way? A time that does not fit, or something we could do better? Just reply. A person reads it, and we help you find a time that works.'] };
}

function month2(p: Reader): Mail {
  if (fewLately(p)) return quiet(p, 'two months');
  const box = p.track === 'fitboxing';
  return { subject: p.adult ? (box ? 'Two months of Fitboxing' : 'Two months in') : `Two months of ${p.name}!`, blocks: [hey(p),
    p.adult ? 'Two months of showing up. Thank you.' : `Two months in! ${boxing(p) ? `Thank you for having ${p.name} train with us` : `Thank you for bringing ${p.name}`}. Every class counts, and it shows.`,
    `How are things going? Is there one thing we could do better for ${p.adult ? 'you' : p.name}? Just reply. A person at ${place(p)} reads it.`,
    `Our favorite way to celebrate: bring a friend. A friend's first class is free. Send them this link: ${friendUrl(p.school)}`,
    ...(p.adult ? [] : [`At home, try: ask ${p.name} which friend they would want ${boxing(p) ? 'in class' : 'on the mat'} with them.`])] };
}

function month3(p: Reader): Mail {
  if (fewLately(p)) return quiet(p, 'three months');
  const mini = p.track === 'mini_tigers';
  return { subject: p.adult ? 'Three months in' : `Three months of ${p.name}: look how far they've come`, blocks: [hey(p),
    p.adult ? "Three months. That's a habit now." : `Three months ago, ${p.name} walked in as ${verb(p, 'a new student', 'new students')}. ${mini ? "Now they know the routine, they bow in, and they're at home on the mat." : boxing(p) ? 'Now they know the routine, the combos stick, and they can push harder than on day one.' : 'Now they know the routine, they bow in with confidence, and they know what the next stripe takes.'}`,
    { button: ['See classes and progress', MEMBER_PAGE] },
    `Two questions, and you can just reply: what is going well? What would make the next three months even better?`,
    p.adult ? 'And ask your instructor about your next goal. We love that conversation.' : `At home, try: ask ${p.name} what they want to ${boxing(p) ? 'be able to do' : 'earn'} next, and write it down together.`,
    p.adult ? 'Thank you for training with us.' : `Thank you for trusting us with ${p.name}.`] };
}

function ask(p: Reader): Mail {
  const link = p.answer || (() => '(their private link)');
  return { subject: p.adult ? 'How is LVLUP going for you?' : `How is LVLUP going for ${p.name}?`, blocks: [hey(p), 'Pick one. It takes 10 seconds.', ...ANSWERS.map(value => ({ button: [ANSWER_NAMES[value], link(value)] as [string, string] })), `A person at ${place(p)} reads every answer. If something isn't right, tell us and we'll fix it. You can also just reply.`] };
}

// --- class milestones ---------------------------------------------------------------------

function milestone(p: Reader, n: number): Mail {
  const line: Record<number, string> = {
    10: p.adult ? "Ten classes. The hard part, starting, is behind you." : `Ten classes! Starting is the hard part, and ${p.name} did it.`,
    25: p.adult ? 'Twenty-five classes. Most people who start something new never get this far.' : `Twenty-five classes! ${p.name} ${verb(p, 'keeps', 'keep')} showing up, and ${boxing(p) ? 'it shows' : "that's what builds a black belt"}.`,
    50: p.adult ? "Fifty classes. That's who you are now." : boxing(p) ? `Fifty classes! That's a lot of rounds, a lot of combos, and a lot of showing up.` : `Fifty classes! That's a lot of bows, a lot of kicks, and a lot of getting back up.`,
  };
  return { subject: p.adult ? `${n} classes!` : `${n} classes for ${p.name}!`, blocks: [hey(p), line[n], p.adult ? 'We see you. High five at your next class.' : `Give them a high five from all of us at ${place(p)}.`] };
}

// --- sparring gear ------------------------------------------------------------------------
// Sparring starts at Camo Belt. These go out at Yellow Belt, the belt before, so the gear is sized
// and ordered in time. No line here may say that sparring starts at Yellow Belt.

const gearLink = (p: Reader): Block[] => [{ button: ['Open the Pro Shop', SHOP] }, p.gear ? `Look for: ${p.gear}.` : 'Look under Training & Sparring.'];
const HAVE_GEAR = 'Already have gear? Reply, and we stop these reminders.';

function gear1(p: Reader): Mail {
  return { subject: 'Yellow Belt! Time to order sparring gear', blocks: [hey(p), `Congratulations ${p.adult ? 'on your' : `to ${p.name} on the`} Yellow ${verb(p, 'Belt', 'Belts')}! Sparring starts at the next belt, Camo Belt. Now is the time to get the gear, so it is ready.`, `Sparring needs a full set of ATA-approved safety gear. Once sparring starts, it comes to every class, because we use it for drills and board breaking too.`,
    'Next step: get sized. Ask at the front desk before or after class. Then order in the Pro Shop.', ...gearLink(p), HAVE_GEAR] };
}
function gear2(p: Reader): Mail {
  return { subject: p.adult ? 'Have you been sized for sparring gear?' : `${verb(p, 'Has', 'Have')} ${p.name} been sized for sparring gear?`, blocks: [hey(p), 'A quick reminder: stop by the front desk at the next class to get sized. It takes a few minutes.', `If sparring starts before the gear is here, that's fine. Instructors change the drills until ${p.adult ? 'you have' : `${p.name} ${verb(p, 'has', 'have')}`} it.`, ...gearLink(p), HAVE_GEAR] };
}
function gear3(p: Reader): Mail {
  return { subject: 'Last reminder: sparring gear', blocks: [hey(p), `This is our last note about gear. Sparring starts at Camo Belt. With the gear ready, ${p.adult ? 'you' : p.name} can join every drill.`, ...gearLink(p), 'Not sure about the size, or the timing? Reply, and we help.'] };
}

// --- upgrades -----------------------------------------------------------------------------

function tigerLeaders(p: Reader): Mail {
  return { subject: `An invitation for ${p.name}: Tiger Leaders`, blocks: [hey(p), `We'd like to invite ${p.name} to our Tiger Leaders Team.`, 'It is for Tigers who are ready for more, on and off the mat. Team members get 15 minutes of bonus training up to twice a week, and unlimited classes.', "It's an invitation, not a requirement.",
    { button: ["See what's included", `${SITE}/upgrade?program=tiger-leaders`] }, `For the price at ${place(p)}, just reply, or ask at the next class.`, `At home, try: ask ${p.name}, "Want to be ${verb(p, 'a Tiger Leader', 'Tiger Leaders')}?" Then let them tell you why.`] };
}
function adp(p: Reader): Mail {
  return { subject: p.adult ? 'An invitation: Athlete Development Program' : `An invitation for ${p.name}: Athlete Development Program`, blocks: [hey(p), `We'd like to invite ${p.adult ? 'you' : p.name} to our Athlete Development Program (ADP).`, 'It is for students 8 and up who want to take their training further: unlimited classes, Xtreme Martial Arts, and Combat & Sparring classes. You can compete, but you do not have to.', "It's an invitation, not a requirement.",
    { button: ["See what's included", `${SITE}/upgrade?program=adp`] }, `For the price at ${place(p)}, just reply, or ask at the next class.`, ...(p.adult ? [] : [`At home, try: tell ${p.name}, "Your instructors noticed you." Then watch their ${verb(p, 'face', 'faces')}.`])] };
}
function legacy(p: Reader): Mail {
  return { subject: p.adult ? 'What comes after ADP: Legacy' : `What comes after ADP for ${p.name}: Legacy`, blocks: [hey(p), `Your instructors think ${p.adult ? 'you are' : `${p.name} ${verb(p, 'is', 'are')}`} ready to hear about Legacy, our instructor training program.`, 'Legacy members have their own classes, keep unlimited training, and learn how to help teach.', "It's an invitation, not a requirement. Reply, or ask at the next class, and we tell you what it takes and what it costs."] };
}

/** How much less than paying every 4 weeks for the same time, in whole percent. */
export const percentLess = (four: number, times: number, price: number) => Math.round((1 - price / (four * times)) * 100);
function plan(p: Reader): Mail {
  const at = p.prices || { four: 0, six: 0, year: 0 };
  return { subject: 'Same classes, a lower price', blocks: [hey(p), `${p.adult ? 'You have' : `${p.name} ${verb(p, 'has', 'have')}`} made training a habit. If ${p.adult ? 'you' : 'they'} plan to keep going, you can pay less for the same classes at ${place(p)}:`, { list: [
    `Every 4 weeks: ${dollars(at.four)}. No long plan.`, `6 months, paid once: ${dollars(at.six)}. That is ${percentLess(at.four, 6.5, at.six)}% less.`, `1 year, paid once: ${dollars(at.year)}. That is ${percentLess(at.four, 13, at.year)}% less.`,
  ] }, `These are our regular prices today${p.many ? ', for each student' : ''}. If you have a family discount, your price can be different. We tell you the exact amount before anything is charged.`, 'Want to switch? Just reply. If you like it the way it is, you do not have to do anything.'] };
}

// --- the list -----------------------------------------------------------------------------

export type MessageDef = {
  key: string; group: Group; name: string; when: string;
  /** Days after the first day of the membership, or after the belt, and how many days it may be late. */
  day: number; late: number;
  counts: 'join' | 'yellow' | 'legacy' | 'classes';
  /** Asks how it is going. At most one a week for each child. */
  checkin?: boolean;
  /** How many classes, for a milestone. */
  classes?: number;
  tracks?: Track[];
  mail: (p: Reader) => Mail;
  text?: (p: Reader) => string;
};

export const MESSAGES: MessageDef[] = [
  { key: 'welcome', group: 'welcome', name: 'Welcome', when: 'The day they join', day: 0, late: 5, counts: 'join', mail: welcome },
  { key: 'book', group: 'welcome', name: 'Book the next class', when: 'Day 1, only when no class is booked. A text when they said yes to texts', day: 1, late: 2, counts: 'join', mail: bookNext, text: bookNextText },
  { key: 'guide', group: 'welcome', name: 'What happens in class', when: 'Day 2', day: 2, late: 4, counts: 'join', mail: guide },
  { key: 'belts', group: 'welcome', name: 'How stripes and belts work', when: 'Day 4', day: 4, late: 5, counts: 'join', mail: belts },
  { key: 'week1', group: 'checkins', name: 'Week 1', when: 'Day 7. Other words when they came less than planned, and then a text if they said yes to texts', day: 7, late: 4, counts: 'join', checkin: true, mail: week1, text: week1Text },
  { key: 'week2', group: 'checkins', name: 'Week 2', when: 'Day 14, when they came at least 3 times (2 on one class a week). If not, staff call', day: 14, late: 4, counts: 'join', checkin: true, mail: week2 },
  { key: 'week3', group: 'checkins', name: 'Week 3, a tip for home', when: 'Day 21', day: 21, late: 5, counts: 'join', mail: tip },
  { key: 'ask1', group: 'question', name: 'How is it going? First time', when: 'Day 23', day: 23, late: 5, counts: 'join', checkin: true, mail: ask },
  { key: 'month1', group: 'checkins', name: 'One month', when: 'Day 30', day: 30, late: 6, counts: 'join', checkin: true, mail: month1 },
  { key: 'tiger_leaders', group: 'upgrades', name: 'Tiger Leaders invitation', when: 'Day 33, for Tigers who came at least 4 times (3 on one class a week), where the school offers it. Staff can say "not yet" before', day: 33, late: 8, counts: 'join', tracks: ['tigers'], mail: tigerLeaders },
  { key: 'month2', group: 'checkins', name: 'Two months', when: 'Day 62. Other words when they came fewer than 4 times in the last 30 days (3 on one class a week)', day: 62, late: 7, counts: 'join', checkin: true, mail: month2 },
  { key: 'plan', group: 'upgrades', name: '6 months or a year', when: 'Day 70, for families who pay every 4 weeks and came at least 16 times (8 on one class a week)', day: 70, late: 21, counts: 'join', mail: plan },
  { key: 'ask2', group: 'question', name: 'How is it going? Second time', when: 'Day 75', day: 75, late: 6, counts: 'join', checkin: true, mail: ask },
  { key: 'month3', group: 'checkins', name: 'Three months', when: 'Day 84. Other words when they came fewer than 4 times in the last 30 days (3 on one class a week)', day: 84, late: 7, counts: 'join', checkin: true, mail: month3 },
  ...[10, 25, 50].map((n): MessageDef => ({ key: `classes${n}`, group: 'milestones', name: `${n} classes`, when: `The day after class ${n}`, day: 1, late: 7, counts: 'classes', classes: n, mail: p => milestone(p, n) })),
  { key: 'gear1', group: 'gear', name: 'Order sparring gear', when: 'The day after Yellow Belt', day: 1, late: 6, counts: 'yellow', tracks: ['beginners', 'adult'], mail: gear1 },
  { key: 'adp', group: 'upgrades', name: 'Athlete Development invitation', when: '4 days after Yellow Belt, from age 8, where the school offers it. Staff can say "not yet" before', day: 4, late: 10, counts: 'yellow', tracks: ['beginners', 'adult'], mail: adp },
  { key: 'gear2', group: 'gear', name: 'Get sized', when: '11 days after Yellow Belt', day: 11, late: 6, counts: 'yellow', tracks: ['beginners', 'adult'], mail: gear2 },
  { key: 'gear3', group: 'gear', name: 'Last gear reminder', when: '21 days after Yellow Belt', day: 21, late: 10, counts: 'yellow', tracks: ['beginners', 'adult'], mail: gear3 },
  { key: 'legacy', group: 'upgrades', name: 'Legacy invitation', when: 'After an ADP student earns Green Belt or higher, and only after staff tap "Send it"', day: 1, late: 45, counts: 'legacy', tracks: ['beginners', 'adult'], mail: legacy },
];
export const messageOf = (key: string) => MESSAGES.find(row => row.key === key);

/** Brothers and sisters can be in one email, but a question or a class count is about one child. */
export const canShare = (def: MessageDef) => def.counts !== 'classes' && def.group !== 'question';

// --- from lines to a text email and a page ---------------------------------------------------

const sign = (school: FirstClassSchool) => ['Team LVLUP', `LVLUP ${FIRST_CLASS_PLACES[school].name}`, FIRST_CLASS_PLACES[school].address];
export function plainText(mail: Mail, school: FirstClassSchool): string {
  const [team, ...where] = sign(school);
  return [...mail.blocks.map(block => typeof block === 'string' ? block : 'list' in block ? block.list.map(line => `- ${line}`).join('\n') : `${block.button[0]}: ${block.button[1]}`), team, where.join('\n')].join('\n\n');
}

const esc = (value: string) => value.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string));
/** Escaped, and every web address can be tapped. */
const line = (value: string) => esc(value).replace(/https:\/\/[^\s<]+[^\s<.,]/g, url => `<a href="${url}" style="color:#1d4ed8">${url.replace('https://', '')}</a>`);

/** "Stop these emails: <address>" becomes a link with those words. */
function foot(footer: string): string {
  const [, words, url] = /^(.+?): (https:\/\/\S+)$/.exec(footer) || [];
  return !footer ? '' : `<br>${url ? `<a href="${esc(url)}" style="color:#6b7280">${esc(words)}</a>` : esc(footer)}`;
}

/** `footer` is the unsubscribe line every one of these emails ends with. */
export function htmlPage(mail: Mail, school: FirstClassSchool, footer: string): string {
  const text = 'margin:0 0 16px;font-size:16px;line-height:1.5;color:#111827';
  const [team, ...where] = sign(school);
  const body = mail.blocks.map(block => {
    if (typeof block === 'string') return `<p style="${text}">${line(block)}</p>`;
    if ('list' in block) return `<ul style="margin:0 0 16px;padding:0 0 0 20px">${block.list.map(item => `<li style="margin:0 0 8px;font-size:16px;line-height:1.5;color:#111827">${line(item)}</li>`).join('')}</ul>`;
    return `<p style="margin:0 0 16px"><a href="${esc(block.button[1])}" style="display:inline-block;min-width:180px;padding:12px 20px;border-radius:10px;background:#1d4ed8;color:#ffffff;font-size:16px;font-weight:600;text-align:center;text-decoration:none">${esc(block.button[0])}</a></p>`;
  }).join('\n');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(mail.subject)}</title></head>
<body style="margin:0;background:#ffffff;font-family:-apple-system,BlinkMacSystemFont,'SF Pro Text','Segoe UI',Roboto,Helvetica,Arial,sans-serif">
<div style="max-width:560px;margin:0 auto;padding:28px 20px">
<p style="margin:0 0 24px;font-size:15px;font-weight:700;color:#1d4ed8">LVLUP ${esc(FIRST_CLASS_PLACES[school].name)}</p>
${body}
<p style="${text};font-weight:600">${team}</p>
<p style="margin:24px 0 0;padding:16px 0 0;border-top:1px solid #e5e7eb;font-size:13px;line-height:1.5;color:#6b7280">${where.map(esc).join('<br>')}${foot(footer.trim())}</p>
</div></body></html>`;
}

// --- what the owner reads -------------------------------------------------------------------

export type Sample = { about: string; channel: 'email' | 'sms'; subject?: string; text: string; mail?: Mail };

const example = (school: FirstClassSchool, track: Track): Reader => track === 'adult' || track === 'fitboxing'
  ? { school, parent: 'Sam', name: 'Sam', adult: true, track, week: 2, classes: 3 }
  : { school, parent: 'Dana', name: { beginners: 'Leo', tigers: 'Mia', mini_tigers: 'Ava' }[track as 'tigers'], adult: false, track, week: track === 'mini_tigers' ? 1 : 2, classes: 3 };

/** Each message once for every wording it really has, at one school. `fitboxing` and `mini`: false where the school has none. */
export function samplesOf(def: MessageDef, school: FirstClassSchool, facts: { prices?: Prices; gear?: string; fitboxing?: boolean; mini?: boolean } = {}): Sample[] {
  const out: Sample[] = [];
  const count = /^month/.test(def.key) ? 8 : def.key === 'plan' ? 18 : def.classes || 3;
  const add = (about: string, reader: Reader) => {
    const mail = def.mail({ ...reader, prices: facts.prices, gear: facts.gear });
    const text = plainText(mail, school);
    if (!out.some(row => row.text === text)) out.push({ about, channel: 'email', subject: mail.subject, text, mail });
  };
  for (const track of def.tracks || TRACKS) {
    if ((track === 'fitboxing' && facts.fitboxing === false) || (track === 'mini_tigers' && facts.mini === false)) continue;
    const reader = { ...example(school, track), classes: count };
    add(TRACK_NAMES[track], reader);
    if (def.key === 'week1' && (track === 'tigers' || track === 'adult')) {
      add(`${TRACK_NAMES[track]}, came less than planned`, { ...reader, classes: 0 });
      out.push({ about: `${TRACK_NAMES[track]}, came less than planned, by text`, channel: 'sms', text: def.text!({ ...reader, classes: 0 }) });
    }
    if (def.key === 'month1' && (track === 'tigers' || track === 'adult')) add(`${TRACK_NAMES[track]}, came less than planned`, { ...reader, classes: 1 });
    if ((def.key === 'month2' || def.key === 'month3') && (track === 'tigers' || track === 'adult')) add(`${TRACK_NAMES[track]}, came only a few times lately`, { ...reader, classes: 1 });
    if (def.key === 'month1' && track === 'tigers') add('Tigers, came less than planned, classes a week not known', { ...reader, classes: 1, week: undefined });
    if (def.key === 'month1' && track === 'tigers') add('Tiger Leaders', { ...reader, leaders: true });
    if (track === 'fitboxing') add('Fitboxing, when a parent or a partner pays', { ...reader, parent: 'Dana', name: 'Kim', adult: false });
    if (def.key === 'book' && (track === 'tigers' || track === 'adult')) out.push({ about: `${TRACK_NAMES[track]}, by text`, channel: 'sms', text: def.text!(reader) });
    if (track === (def.tracks?.[0] || 'tigers') && canShare(def)) {
      const two = { ...reader, name: `${reader.name} and Noah`, many: true };
      add('Two children in one email', two);
      if (def.key === 'week1' || def.key === 'month1') add('Two children in one email, came less than planned', { ...two, classes: 1 });
      if (def.key === 'month2' || def.key === 'month3') add('Two children in one email, came only a few times lately', { ...two, classes: 1 });
    }
  }
  return out;
}

/** Changes when any word of a group changes. A group sends only while the owner has read these exact words. */
export function wordsMark(group: Group): string {
  const all = MESSAGES.filter(row => row.group === group).flatMap(row => samplesOf(row, 'waunakee', { prices: { four: 10_000, six: 58_500, year: 110_500 }, gear: 'Item' }).map(sample => `${row.key}|${row.day}|${sample.about}|${sample.subject || ''}|${sample.text}`));
  return createHash('sha256').update(all.join('\n')).digest('hex').slice(0, 16);
}
