/**
 * Belt-test promotion rules. Pure: ladders come from ranks.ts, and the next
 * step uses the same one-step order as the rank journey. Nothing here writes.
 *
 * Color ranks move one step. Black-belt midterms keep the current rank.
 * Degree tests move up one degree. Tigers in a non-Tiger session move onto
 * Taekwondo: White/Orange/Yellow (and the animal steps with them) go to
 * Orange; Camo/Green/Purple go to Yellow; Blue/Brown/Red go to Camo Recommended.
 */
import { nextBelt } from './journey.ts';
import { rankById, ranksForProgram, type RankDef } from './ranks.ts';

export const PROMOTE_OUTCOMES = ['pass', 'midterm', 'no_show', 'not_passed'] as const;
export type PromoteOutcome = (typeof PROMOTE_OUTCOMES)[number];

export const PROMOTE_TEST_TYPES = ['color', 'midterm', 'degree', 'tiger_to_tkd', 'double', 'manual'] as const;
export type PromoteTestType = (typeof PROMOTE_TEST_TYPES)[number];

const TIGER_PROGRAMS = new Set(['tiger', 'mini_tiger']);

/** Color group each Tiger / Mini Tiger step belongs to, including the animal rank after that color. */
const TIGER_COLOR: Record<string, 'white' | 'orange' | 'yellow' | 'camo' | 'green' | 'purple' | 'blue' | 'brown' | 'red'> = {
  white: 'white', ara: 'white',
  orange: 'orange', baeoh: 'orange',
  yellow: 'yellow', cheeri: 'yellow',
  camo: 'camo', raon: 'camo',
  green: 'green', suri: 'green',
  purple: 'purple', choa: 'purple',
  blue: 'blue', mir: 'blue',
  brown: 'brown', narsha: 'brown',
  red: 'red', baron: 'red',
};

const TIGER_TO_TKD: Record<string, string> = {
  white: 'songahm.orange',
  orange: 'songahm.orange',
  yellow: 'songahm.orange',
  camo: 'songahm.yellow',
  green: 'songahm.yellow',
  purple: 'songahm.yellow',
  blue: 'songahm.camo_recommended',
  brown: 'songahm.camo_recommended',
  red: 'songahm.camo_recommended',
};

export function isPromoteOutcome(value: unknown): value is PromoteOutcome {
  return (PROMOTE_OUTCOMES as readonly string[]).includes(String(value || ''));
}

export function isPromoteTestType(value: unknown): value is PromoteTestType {
  return (PROMOTE_TEST_TYPES as readonly string[]).includes(String(value || ''));
}

export function isTigerProgram(program: string | null | undefined): boolean {
  return TIGER_PROGRAMS.has(String(program || ''));
}

export function isDegreeRank(rank: RankDef | null): boolean {
  return Boolean(rank && (rank.stripeSystem === 'degree' || (rank.degreeBars != null && rank.degreeBars >= 1)));
}

export function tigerSessionFromEvent(input: { programCode?: string | null; name?: string | null }): boolean {
  const code = String(input.programCode || '').trim();
  if (code === 'tiger' || code === 'mini_tiger') return true;
  if (code === 'songahm') return false;
  const name = String(input.name || '').toLowerCase();
  if (!name) return false;
  const tiger = /\btigers?\b/.test(name) || /\bmini[\s-]*tigers?\b/.test(name);
  const tkd = /taekwondo|songahm|\btkd\b/.test(name);
  return tiger && !tkd;
}

/** Taekwondo rank a Tiger receives when they test in a non-Tiger session. */
export function tigerToTaekwondo(canonicalId: string | null): string | null {
  const rank = canonicalId ? rankById(canonicalId) : null;
  if (!rank || !isTigerProgram(rank.program)) return null;
  const step = rank.canonicalId.split('.')[1] || '';
  const color = TIGER_COLOR[step];
  return color ? TIGER_TO_TKD[color] : null;
}

export function nextRankId(canonicalId: string | null): string | null {
  if (!canonicalId) return null;
  return nextBelt(canonicalId)?.rank.canonicalId || null;
}

export function rankAfterSteps(canonicalId: string | null, steps: number): string | null {
  let current = canonicalId;
  for (let i = 0; i < steps; i++) {
    current = nextRankId(current);
    if (!current) return null;
  }
  return current;
}

export type RankChoice = { canonicalId: string; name: string; program: string };

export function rankChoicesFor(canonicalId: string | null, tigerSession: boolean): RankChoice[] {
  const rank = canonicalId ? rankById(canonicalId) : null;
  if (!rank) return [];
  const programs = [rank.program];
  if (isTigerProgram(rank.program) && !tigerSession) programs.push('songahm');
  const seen = new Set<string>();
  const out: RankChoice[] = [];
  for (const program of programs) {
    for (const row of ranksForProgram(program)) {
      if (seen.has(row.canonicalId)) continue;
      seen.add(row.canonicalId);
      out.push({ canonicalId: row.canonicalId, name: row.name, program: row.program });
    }
  }
  return out;
}

export type ProposedPromotion = {
  currentRankId: string | null;
  currentRankName: string;
  proposedRankId: string | null;
  proposedRankName: string | null;
  testType: PromoteTestType;
  outcome: PromoteOutcome;
  blackBelt: boolean;
  promotes: boolean;
};

function named(id: string | null): string | null {
  return id ? rankById(id)?.name || id : null;
}

/**
 * Default proposal for one tester. Staff exceptions (no-show, did not pass,
 * midterm, double, manual) override this on the review screen.
 */
export function proposePromotion(input: {
  canonicalId: string | null;
  rankLabel?: string | null;
  tigerSession: boolean;
  registrationStatus?: string | null;
  eventName?: string | null;
}): ProposedPromotion {
  const rank = input.canonicalId ? rankById(input.canonicalId) : null;
  const currentRankName = rank?.name || String(input.rankLabel || '').trim() || 'Rank not on file';
  const blackBelt = isDegreeRank(rank);
  const status = String(input.registrationStatus || '');
  if (status === 'no_show' || status === 'not_passed' || status === 'withdrawn') {
    return {
      currentRankId: rank?.canonicalId || null,
      currentRankName,
      proposedRankId: rank?.canonicalId || null,
      proposedRankName: currentRankName,
      testType: blackBelt ? 'degree' : 'color',
      outcome: status === 'no_show' ? 'no_show' : 'not_passed',
      blackBelt,
      promotes: false,
    };
  }

  if (blackBelt) {
    const midtermEvent = /\bmidterm\b/i.test(String(input.eventName || ''));
    if (midtermEvent) {
      return {
        currentRankId: rank!.canonicalId,
        currentRankName,
        proposedRankId: rank!.canonicalId,
        proposedRankName: currentRankName,
        testType: 'midterm',
        outcome: 'midterm',
        blackBelt: true,
        promotes: false,
      };
    }
    const next = nextRankId(rank!.canonicalId);
    return {
      currentRankId: rank!.canonicalId,
      currentRankName,
      proposedRankId: next,
      proposedRankName: named(next),
      testType: 'degree',
      outcome: 'pass',
      blackBelt: true,
      promotes: Boolean(next),
    };
  }

  if (rank && isTigerProgram(rank.program) && !input.tigerSession) {
    const mapped = tigerToTaekwondo(rank.canonicalId);
    return {
      currentRankId: rank.canonicalId,
      currentRankName,
      proposedRankId: mapped,
      proposedRankName: named(mapped),
      testType: 'tiger_to_tkd',
      outcome: 'pass',
      blackBelt: false,
      promotes: Boolean(mapped),
    };
  }

  const next = nextRankId(rank?.canonicalId || null);
  return {
    currentRankId: rank?.canonicalId || null,
    currentRankName,
    proposedRankId: next,
    proposedRankName: named(next),
    testType: 'color',
    outcome: 'pass',
    blackBelt: false,
    promotes: Boolean(next),
  };
}

export type AppliedException = {
  outcome: PromoteOutcome;
  testType: PromoteTestType;
  newRankId: string | null;
  newRankName: string | null;
  promotes: boolean;
};

/** Apply a staff exception on top of the default proposal. */
export function applyException(input: {
  proposal: ProposedPromotion;
  outcome?: unknown;
  testType?: unknown;
  newRankId?: unknown;
  tigerSession: boolean;
}): AppliedException {
  const outcome = isPromoteOutcome(input.outcome) ? input.outcome : input.proposal.outcome;
  if (outcome === 'no_show' || outcome === 'not_passed') {
    return {
      outcome,
      testType: input.proposal.blackBelt ? (input.proposal.testType === 'midterm' ? 'midterm' : 'degree') : input.proposal.testType,
      newRankId: input.proposal.currentRankId,
      newRankName: input.proposal.currentRankName,
      promotes: false,
    };
  }
  if (outcome === 'midterm' || input.testType === 'midterm') {
    return {
      outcome: 'midterm',
      testType: 'midterm',
      newRankId: input.proposal.currentRankId,
      newRankName: input.proposal.currentRankName,
      promotes: false,
    };
  }

  const requestedType = isPromoteTestType(input.testType) ? input.testType : input.proposal.testType;
  let newRankId = String(input.newRankId || '').trim() || input.proposal.proposedRankId;
  if (requestedType === 'double' && !String(input.newRankId || '').trim()) {
    const from = input.proposal.testType === 'tiger_to_tkd'
      ? input.proposal.proposedRankId
      : input.proposal.currentRankId;
    newRankId = rankAfterSteps(from, input.proposal.testType === 'tiger_to_tkd' ? 1 : 2) || newRankId;
  }
  if (requestedType === 'manual' && !String(input.newRankId || '').trim()) {
    newRankId = input.proposal.proposedRankId;
  }

  const rank = newRankId ? rankById(newRankId) : null;
  if (newRankId && !rank) {
    return {
      outcome: 'pass',
      testType: requestedType,
      newRankId: null,
      newRankName: null,
      promotes: false,
    };
  }

  const current = input.proposal.currentRankId ? rankById(input.proposal.currentRankId) : null;
  if (rank && current && rank.canonicalId === current.canonicalId) {
    return {
      outcome: input.proposal.blackBelt ? 'midterm' : 'pass',
      testType: input.proposal.blackBelt ? 'midterm' : requestedType,
      newRankId: rank.canonicalId,
      newRankName: rank.name,
      promotes: false,
    };
  }

  let testType = requestedType;
  if (rank && current && isTigerProgram(current.program) && rank.program === 'songahm' && testType === 'color') {
    testType = 'tiger_to_tkd';
  }
  if (rank && current && rank.program === current.program && rank.sortOrder > current.sortOrder) {
    const one = nextRankId(current.canonicalId);
    if (one && rank.canonicalId !== one && testType !== 'manual' && testType !== 'tiger_to_tkd') testType = 'double';
  }

  return {
    outcome: 'pass',
    testType,
    newRankId: rank?.canonicalId || null,
    newRankName: rank?.name || null,
    promotes: Boolean(rank && rank.canonicalId !== input.proposal.currentRankId),
  };
}
