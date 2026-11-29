/**
 * Shared team score ledger.
 *
 * Single source of truth for the chronological point history (solves,
 * hint penalties, organizer adjustments) and the derived score summary.
 * Used by `getLeaderboardData`, the team dashboard, and `/api/team/[teamId]/score-history`.
 */

export type LedgerEventType =
  | "SOLVE"
  | "HINT_PENALTY"
  | "ORGANIZER_BONUS"
  | "ORGANIZER_PENALTY";

export interface LedgerEvent {
  id: string;
  type: LedgerEventType;
  title: string;
  amount: number; // positive or negative
  scoreAfter: number;
  reason?: string;
  authorName?: string;
  timestamp: string; // ISO string
}

export interface LedgerSummary {
  score: number;
  totalGained: number;
  totalPenalties: number;
  totalAdjustments: number;
}

export type LedgerActor = { name?: string | null; email?: string | null } | null | undefined;

/**
 * Minimal structural shape of a Prisma team include with submissions /
 * hintUnlocks / scoreAdjustments (both call sites select at least these).
 */
export interface LedgerTeamData {
  submissions: Array<{
    id: string;
    createdAt: Date;
    pointsAwarded: number;
    puzzle: { orderIndex: number; title: string; basePoints: number } | null;
  }>;
  hintUnlocks: Array<{
    id: string;
    unlockedAt: Date;
    hint: {
      orderIndex: number;
      penaltyPoints: number;
      puzzle: { orderIndex: number; title: string } | null;
    } | null;
    unlockedBy?: LedgerActor;
  }>;
  scoreAdjustments: Array<{
    id: string;
    amount: number;
    reason: string;
    createdAt: Date;
    createdBy?: LedgerActor;
  }>;
}

export interface ComputeLedgerOptions {
  /**
   * Hint-author display differs between surfaces: the dashboard falls back to
   * the unlocker's email prefix, the leaderboard to a plain "Teammate".
   * Preserved as an injection point so neither surface changes behavior.
   */
  resolveHintAuthor?: (actor: LedgerActor) => string;
  formatSolveTitle?: (puzzle: { orderIndex: number; title: string } | null) => string;
  formatHintTitle?: (
    hint: { orderIndex: number; puzzle: { orderIndex: number; title: string } | null } | null,
    authorName: string
  ) => string;
  formatAdjustmentTitle?: (
    adj: { amount: number; reason: string },
    authorName: string
  ) => string;
}

export function computeLedger(
  team: LedgerTeamData,
  options: ComputeLedgerOptions = {}
): { pointHistory: LedgerEvent[]; summary: LedgerSummary } {
  const resolveHintAuthor =
    options.resolveHintAuthor ?? ((actor: LedgerActor) => actor?.name || "Teammate");
  const formatSolveTitle =
    options.formatSolveTitle ??
    ((puzzle) => (puzzle ? `Solved #${puzzle.orderIndex}: ${puzzle.title}` : "Puzzle Solved"));
  const formatHintTitle =
    options.formatHintTitle ??
    ((hint) => {
      const puzzleRef = hint?.puzzle ? `#${hint.puzzle.orderIndex}: ${hint.puzzle.title}` : "Puzzle";
      return `Hint #${hint?.orderIndex ?? 1} — ${puzzleRef}`;
    });
  const formatAdjustmentTitle =
    options.formatAdjustmentTitle ??
    ((adj) => (adj.amount >= 0 ? `Bonus (+${adj.amount})` : `Penalty (${adj.amount})`));

  type RawEvent = {
    id: string;
    date: Date;
    type: LedgerEventType;
    title: string;
    amount: number;
    reason?: string;
    authorName?: string;
  };

  const rawEvents: RawEvent[] = [];

  // 1. Solves (+base points)
  for (const sub of team.submissions) {
    const solvePoints = sub.puzzle?.basePoints ?? sub.pointsAwarded ?? 100;
    rawEvents.push({
      id: `solve-${sub.id}`,
      date: sub.createdAt,
      type: "SOLVE",
      title: formatSolveTitle(sub.puzzle),
      amount: solvePoints,
      reason: "Correct answer submitted",
    });
  }

  // 2. Hint Penalties (-penalty points)
  for (const unlock of team.hintUnlocks) {
    const penalty = unlock.hint?.penaltyPoints ?? 20;
    const authorName = resolveHintAuthor(unlock.unlockedBy);
    rawEvents.push({
      id: `hint-${unlock.id}`,
      date: unlock.unlockedAt,
      type: "HINT_PENALTY",
      title: formatHintTitle(unlock.hint, authorName),
      amount: -penalty,
      reason: "Hint unlocked",
      authorName,
    });
  }

  // 3. Organizer Adjustments (+/- amount)
  for (const adj of team.scoreAdjustments) {
    const isBonus = adj.amount >= 0;
    const authorName = adj.createdBy?.name || "Organizer";
    rawEvents.push({
      id: `adj-${adj.id}`,
      date: adj.createdAt,
      type: isBonus ? "ORGANIZER_BONUS" : "ORGANIZER_PENALTY",
      title: formatAdjustmentTitle(adj, authorName),
      amount: adj.amount,
      reason: adj.reason,
      authorName,
    });
  }

  // Chronological sort
  rawEvents.sort((a, b) => a.date.getTime() - b.date.getTime());

  // Compute rolling score
  let rolling = 0;
  let totalGained = 0;
  let totalPenalties = 0;
  let totalAdjustments = 0;

  const pointHistory: LedgerEvent[] = [];

  for (const ev of rawEvents) {
    if (ev.type === "SOLVE") {
      totalGained += ev.amount;
    } else if (ev.type === "HINT_PENALTY") {
      totalPenalties += Math.abs(ev.amount);
    } else {
      totalAdjustments += ev.amount;
    }

    rolling = rolling + ev.amount;

    pointHistory.push({
      id: ev.id,
      type: ev.type,
      title: ev.title,
      amount: ev.amount,
      scoreAfter: rolling,
      reason: ev.reason,
      authorName: ev.authorName,
      timestamp: ev.date.toISOString(),
    });
  }

  return {
    pointHistory,
    summary: { score: rolling, totalGained, totalPenalties, totalAdjustments },
  };
}
