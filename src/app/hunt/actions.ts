"use server";

import { getServerSession } from "next-auth";
import { authOptions, getAuthoritativeUser } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { normalizeAnswer, stripDangerousChars, isValidEntityId } from "@/lib/utils";
import { checkLockout, recordWrongAttempt, clearAttemptsOnSuccess } from "@/lib/lockout";
import { revalidatePath } from "next/cache";
import { getEffectiveSystemConfig } from "@/lib/competition";
import { invalidateLeaderboardCache } from "@/lib/scoring";
import { invalidateTeamDashboardCache } from "@/lib/dashboardCache";
import { buildExpeditionLadder } from "@/lib/hunt/realmsRegistry";
import { redis } from "@/lib/redis";

export type SubmitResult = {
  success: boolean;
  isCorrect?: boolean;
  pointsAwarded?: number;
  lockedOut?: boolean;
  remainingSeconds?: number;
  message?: string;
  error?: string;
  nextPuzzleData?: {
    id: string;
    orderIndex: number;
    realmId?: number;
    realmOrderIndex?: number;
    waypointKey?: string;
    landmarkName?: string;
    title: string;
    description: string;
    assetUrl: string | null;
    assetType: string | null;
    assets?: Array<{
      id: string;
      title?: string | null;
      url: string;
      type: string;
    }>;
    basePoints: number;
    isSolved: boolean;
    isActive: boolean;
    isLocked: boolean;
    hints: Array<{
      id: string;
      orderIndex: number;
      penaltyPoints: number;
      unlockDelayMinutes: number;
      isUnlocked: boolean;
      availableAt?: number;
      content?: string;
      unlockedByName?: string | null;
    }>;
    attemptsCount: number;
  } | null;
};

/**
 * Evaluates puzzle submissions server-side with normalized matching,
 * Redis anti-brute-force rate limiting, and atomic Q1 roster freeze.
 */
export async function submitPuzzleAnswerAction(
  puzzleId: string,
  answerText: string
): Promise<SubmitResult> {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user) {
      return { success: false, error: "Unauthorized. Please sign in." };
    }

    const user = await getAuthoritativeUser(session);
    const teamId = user?.teamId ?? null;

    if (!user || !teamId || !isValidEntityId(teamId)) {
      return { success: false, error: "You must be part of a team to submit answers." };
    }

    if (!isValidEntityId(puzzleId)) {
      return { success: false, error: "Invalid puzzle identifier." };
    }

    if (typeof answerText !== "string" || answerText.length > 500) {
      return { success: false, error: "Please enter a valid answer (maximum 500 characters)." };
    }

    const normalizedAttempt = normalizeAnswer(answerText);
    if (!normalizedAttempt) {
      return { success: false, error: "Please enter an answer." };
    }

    // Check system competition state and authoritative server timestamps (fast in-memory cache)
    const systemConfig = await getEffectiveSystemConfig();
    const serverNow = new Date();

    if (systemConfig?.endTime && serverNow >= systemConfig.endTime) {
      return {
        success: false,
        error: "Submissions are closed. The hunt has concluded.",
      };
    }

    if (systemConfig?.startTime && serverNow < systemConfig.startTime) {
      return {
        success: false,
        error: "Submissions are closed. The hunt has not started yet.",
      };
    }

    const compState = systemConfig?.competitionState ?? "UPCOMING";
    if (compState !== "LIVE" && compState !== "FROZEN") {
      return {
        success: false,
        error: `Submissions are currently closed. Competition status: ${compState}.`,
      };
    }

    // Rate-limiting & race-condition defense: 1 submission attempt per 1 second per team
    const throttleKey = `throttle:sub:${teamId}`;
    try {
      const currentIncr = await redis.incr(throttleKey);
      if (currentIncr === 1) {
        await redis.expire(throttleKey, 1);
      } else {
        return {
          success: false,
          error: "Too many requests. Please wait a second between submissions.",
        };
      }
    } catch {
      // Graceful fallback if Redis is unavailable
    }

    // Fetch ONLY the required puzzle verification fields (lean query without heavy nested relation joins)
    const puzzle = await prisma.puzzle.findUnique({
      where: { id: puzzleId },
      select: {
        id: true,
        orderIndex: true,
        title: true,
        basePoints: true,
        acceptedAnswers: true,
      },
    });

    if (!puzzle) {
      return { success: false, error: "Puzzle not found." };
    }

    // DEFENSE AGAINST ANSWER ORACLE: Check duplicate solves & progression BEFORE evaluating answers!
    // 1. Check if already solved by the team
    const alreadySolved = await prisma.submission.findFirst({
      where: { teamId, puzzleId: puzzle.id, isCorrect: true },
      select: { id: true },
    });
    if (alreadySolved) {
      return { success: true, isCorrect: true, message: "Puzzle already solved by your team!" };
    }

    // 2. Verify progression: for stage > 1, verify immediate predecessor is solved
    if (puzzle.orderIndex > 1) {
      const prevSolved = await prisma.submission.findFirst({
        where: {
          teamId,
          puzzle: { orderIndex: puzzle.orderIndex - 1 },
          isCorrect: true,
        },
        select: { id: true },
      });
      if (!prevSolved) {
        return { success: false, error: "This puzzle is locked! Complete preceding puzzles first." };
      }
    }

    // Check Redis anti-brute-force lockout state for the TEAM
    const lockout = await checkLockout(teamId, puzzle.id);
    if (lockout.isLocked) {
      return {
        success: false,
        lockedOut: true,
        remainingSeconds: lockout.remainingSeconds,
        error: `Your team is locked out! Please wait ${lockout.remainingSeconds}s before trying again.`,
      };
    }

    // Check against accepted answers
    const matchesAnswer = puzzle.acceptedAnswers.some(
      (ans) => normalizeAnswer(ans) === normalizedAttempt
    );

    // ==========================================
    // 1. FAST PATH: INCORRECT ANSWER (< 150ms)
    // ==========================================
    if (!matchesAnswer) {
      // Record wrong attempt in Redis for the TEAM & trigger lockout if threshold is breached.
      // Shared across all team members atomically via Redis INCR.
      const attemptResult = await recordWrongAttempt(teamId, puzzle.id, {
        maxAttempts: systemConfig?.lockoutMaxAttempts ?? 5,
        windowMinutes: systemConfig?.lockoutWindowMinutes ?? 2,
        lockoutMinutes: systemConfig?.lockoutDurationMinutes ?? 5,
      });

      // Record submission audit in DB
      const cleanAttempt = stripDangerousChars(answerText).trim().slice(0, 500);
      await prisma.submission.create({
        data: {
          teamId,
          puzzleId: puzzle.id,
          attemptText: cleanAttempt,
          isCorrect: false,
          pointsAwarded: 0,
        },
      });

      if (attemptResult.lockedOutNow) {
        return {
          success: false,
          isCorrect: false,
          lockedOut: true,
          remainingSeconds: attemptResult.remainingSeconds,
          error: `Too many incorrect attempts. Please wait ${attemptResult.remainingSeconds}s before trying again.`,
        };
      }

      return {
        success: false,
        isCorrect: false,
        lockedOut: false,
        message: "Incorrect answer. Please try again.",
      };
    }

    // ==========================================
    // 2. CORRECT ANSWER BRANCH
    // ==========================================
    // Clear wrong attempts in Redis for the team on this puzzle
    await clearAttemptsOnSuccess(teamId, puzzle.id);

    // Process solve transaction with Team row lock.
    // Concurrency safety: locking the Team row first guarantees both that
    // two teammates submitting the right answer cannot both insert a winning row
    // AND that hint penalty computation sees any concurrent hint unlock cleanly.
    let netPoints = puzzle.basePoints;
    let solveSucceeded = false;
    let nextUnsolvedPuzzleId: string | null = null;
    try {
      await prisma.$transaction(async (tx) => {
        if (!isValidEntityId(teamId)) {
          throw new Error("Invalid team identifier format");
        }
        await tx.$queryRaw`SELECT id FROM "Team" WHERE id = ${teamId} FOR UPDATE`;

        const concurrentWin = await tx.submission.findFirst({
          where: { teamId, puzzleId: puzzle.id, isCorrect: true },
          select: { id: true },
        });
        if (concurrentWin) {
          throw new Error("ALREADY_SOLVED_BY_TEAM");
        }

        // Always account for any TeamHintUnlock penalties on this puzzle (allowing negative net points)
        // so Submission.pointsAwarded matches computeLedger() even if hintsEnabled changes later.
        const unlockedHints = await tx.teamHintUnlock.findMany({
          where: { teamId, hint: { puzzleId: puzzle.id } },
          include: { hint: { select: { penaltyPoints: true } } },
        });
        const totalPenalty = unlockedHints.reduce((sum, u) => sum + (u.hint?.penaltyPoints ?? 0), 0);
        netPoints = puzzle.basePoints - totalPenalty;

        const cleanAttempt = stripDangerousChars(answerText).trim().slice(0, 500);
        await tx.submission.create({
          data: {
            teamId,
            puzzleId: puzzle.id,
            attemptText: cleanAttempt,
            isCorrect: true,
            pointsAwarded: netPoints,
          },
        });

        const currentTeam = await tx.team.findUnique({
          where: { id: teamId },
          select: { isFrozen: true },
        });

        const updateData: { isFrozen?: boolean; currentPuzzleId?: string } = {};
        if (!currentTeam?.isFrozen) {
          updateData.isFrozen = true;
          await tx.joinRequest.deleteMany({
            where: { teamId },
          });
        }

        // Fast next puzzle lookup in linear ladder
        const nextPuzzle = await tx.puzzle.findFirst({
          where: { orderIndex: { gt: puzzle.orderIndex } },
          orderBy: { orderIndex: "asc" },
          select: { id: true },
        });

        if (nextPuzzle) {
          updateData.currentPuzzleId = nextPuzzle.id;
          nextUnsolvedPuzzleId = nextPuzzle.id;
        }

        await tx.team.update({
          where: { id: teamId },
          data: updateData,
        });

        solveSucceeded = true;
      });
    } catch (txErr) {
      // Two concurrent correct submissions: only one insert wins; the loser is
      // reported as "already solved", not as an error.
      if (txErr instanceof Error && txErr.message === "ALREADY_SOLVED_BY_TEAM") {
        return { success: true, isCorrect: true, message: "Puzzle already solved by your team!" };
      }
      // Reconciliation fallback for races that slip past the in-transaction guard.
      if (!solveSucceeded && (await alreadySolvedNow(teamId, puzzle.id))) {
        return { success: true, isCorrect: true, message: "Puzzle already solved by your team!" };
      }
      throw txErr;
    }

    let nextPuzzleData: SubmitResult["nextPuzzleData"] = null;
    if (nextUnsolvedPuzzleId) {
      const nextP = await prisma.puzzle.findUnique({
        where: { id: nextUnsolvedPuzzleId },
        include: {
          hints: {
            orderBy: { orderIndex: "asc" },
            include: {
              teamUnlocks: {
                where: { teamId },
                include: { unlockedBy: { select: { name: true, email: true } } },
              },
            },
          },
          assets: {
            orderBy: { orderIndex: "asc" },
          },
        },
      });

      if (nextP) {
        const now = Date.now();
        const expeditionLadder = buildExpeditionLadder(systemConfig?.activeWaypointKeys);
        const ladderItem = expeditionLadder.find((item) => item.orderIndex === nextP.orderIndex);

        const normalizedAssets = nextP.assets && nextP.assets.length > 0
          ? nextP.assets.map((a) => ({
              id: a.id,
              title: a.title,
              url: a.url,
              type: a.type,
            }))
          : (nextP.assetUrl
              ? [{ id: `legacy-${nextP.id}`, title: "Primary Evidence", url: nextP.assetUrl, type: nextP.assetType || "image" }]
              : []);

        nextPuzzleData = {
          id: nextP.id,
          orderIndex: nextP.orderIndex,
          realmId: ladderItem?.realmId ?? 1,
          realmOrderIndex: ladderItem?.realmOrderIndex ?? nextP.orderIndex,
          waypointKey: ladderItem?.waypointKey,
          landmarkName: ladderItem?.landmarkName ?? `Checkpoint #${nextP.orderIndex}`,
          title: nextP.title,
          description: nextP.description,
          assetUrl: nextP.assetUrl,
          assetType: nextP.assetType,
          assets: normalizedAssets,
          basePoints: nextP.basePoints,
          isSolved: false,
          isActive: true,
          isLocked: false,
          hints: !systemConfig?.hintsEnabled
            ? []
            : nextP.hints.map((h) => {
                const unlockRecord = h.teamUnlocks[0];
                const isUnlocked = Boolean(unlockRecord);
                const availableAt =
                  h.unlockDelayMinutes > 0
                    ? now + h.unlockDelayMinutes * 60 * 1000
                    : undefined;

                return {
                  id: h.id,
                  orderIndex: h.orderIndex,
                  penaltyPoints: h.penaltyPoints,
                  unlockDelayMinutes: h.unlockDelayMinutes,
                  isUnlocked,
                  availableAt,
                  content: isUnlocked ? h.content : undefined,
                  unlockedByName: isUnlocked
                    ? unlockRecord?.unlockedBy?.name ||
                      unlockRecord?.unlockedBy?.email?.split("@")[0] ||
                      "Crew Member"
                    : null,
                };
              }),
          attemptsCount: 0,
        };
      }
    }

    invalidateLeaderboardCache();
    await invalidateTeamDashboardCache(teamId);
    revalidatePath("/hunt");
    revalidatePath("/leaderboard");
    revalidatePath("/dashboard");

    return {
      success: true,
      isCorrect: true,
      pointsAwarded: netPoints,
      message:
        netPoints >= 0
          ? `Correct! You solved "${puzzle.title}" and earned ${netPoints} points!`
          : `Correct! You solved "${puzzle.title}" (net ${netPoints} points after hint penalties).`,
      nextPuzzleData,
    };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Failed to evaluate submission.";
    return { success: false, error: message };
  }
}

async function alreadySolvedNow(teamId: string, puzzleId: string): Promise<boolean> {
  const solved = await prisma.submission.findFirst({
    where: { teamId, puzzleId, isCorrect: true },
    select: { id: true },
  });
  return Boolean(solved);
}

/**
 * Unlocks a timed hint for the entire team.
 * Logs which team member authorized the unlock and deducts penalty points.
 */
export async function unlockHintAction(hintId: string): Promise<{
  success: boolean;
  hintContent?: string;
  penalty?: number;
  unlockedByName?: string;
  error?: string;
}> {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user) return { success: false, error: "Unauthorized." };

    const user = await getAuthoritativeUser(session);

    if (!user?.teamId || !user.team) {
      return { success: false, error: "You must be in a team to unlock hints." };
    }
    const userId = user.id;

    if (!isValidEntityId(hintId)) {
      return { success: false, error: "Invalid hint identifier." };
    }

    const teamId = user.teamId;

    // Verify competition state allows hint unlocking using authoritative server timestamps
    const systemConfig = await getEffectiveSystemConfig();
    const serverNow = new Date();

    if (systemConfig?.endTime && serverNow >= systemConfig.endTime) {
      return {
        success: false,
        error: "Hints cannot be unlocked. The hunt has concluded.",
      };
    }

    if (systemConfig?.startTime && serverNow < systemConfig.startTime) {
      return {
        success: false,
        error: "Hints cannot be unlocked. The hunt has not started yet.",
      };
    }

    const compState = systemConfig?.competitionState ?? "UPCOMING";
    if (compState !== "LIVE" && compState !== "FROZEN") {
      return {
        success: false,
        error: `Hints cannot be unlocked while competition is ${compState}.`,
      };
    }

    if (systemConfig && systemConfig.hintsEnabled === false) {
      return {
        success: false,
        error: "Hints are currently disabled by organizers.",
      };
    }

    const hint = await prisma.hint.findUnique({
      where: { id: hintId },
      include: {
        puzzle: true,
        teamUnlocks: {
          where: { teamId },
          include: { unlockedBy: { select: { name: true, email: true } } },
        },
      },
    });

    if (!hint) return { success: false, error: "Hint not found." };

    // Check if already unlocked
    if (hint.teamUnlocks.length > 0) {
      const unlocker = hint.teamUnlocks[0].unlockedBy;
      return {
        success: true,
        hintContent: hint.content,
        penalty: hint.penaltyPoints,
        unlockedByName: unlocker?.name || unlocker?.email?.split("@")[0] || "Teammate",
      };
    }

    // Check if team has already solved this puzzle
    const alreadySolved = await prisma.submission.findFirst({
      where: { teamId, puzzleId: hint.puzzleId, isCorrect: true },
    });
    if (alreadySolved) {
      return { success: false, error: "This puzzle is already solved by your team! Hints can no longer be unlocked." };
    }

    // Verify team has reached this puzzle (all preceding puzzles solved)
    const precedingUnsolved = await prisma.puzzle.count({
      where: {
        orderIndex: { lt: hint.puzzle.orderIndex },
        submissions: {
          none: { teamId, isCorrect: true },
        },
      },
    });
    if (precedingUnsolved > 0) {
      return { success: false, error: "Cannot unlock hints for locked puzzles." };
    }

    // Enforce the timed delay strictly on the server side (never client-side).
    // Delay begins from when the team reached/unlocked this puzzle:
    // - For Puzzle #1: hunt start time (or team creation time if later).
    // - For Puzzle #N (orderIndex > 1): timestamp when team solved Puzzle #(N-1).
    if (hint.unlockDelayMinutes > 0) {
      let anchorDate: Date;
      if (hint.puzzle.orderIndex > 1) {
        const precedingSolve = await prisma.submission.findFirst({
          where: {
            teamId,
            puzzle: { orderIndex: hint.puzzle.orderIndex - 1 },
            isCorrect: true,
          },
          select: { createdAt: true },
        });
        anchorDate = precedingSolve?.createdAt ?? systemConfig?.startTime ?? hint.puzzle.createdAt;
      } else {
        const compStart = systemConfig?.startTime;
        anchorDate = compStart && compStart > user.team.createdAt ? compStart : user.team.createdAt;
      }

      const availableAt = new Date(anchorDate).getTime() + hint.unlockDelayMinutes * 60 * 1000;
      const now = Date.now();
      if (now < availableAt) {
        const remainingMs = availableAt - now;
        const remainingSec = Math.ceil(remainingMs / 1000);
        const minutesLeft = Math.ceil(remainingMs / 60000);
        const timeMsg = remainingSec < 60 ? `${remainingSec} second${remainingSec === 1 ? "" : "s"}` : `${minutesLeft} minute${minutesLeft === 1 ? "" : "s"}`;
        return {
          success: false,
          error: `This hint is sealed. It unlocks in ${timeMsg}.`,
        };
      }
    }

    // Create unlock record & freeze roster atomically under the Team row lock
    // so a teammate solving the puzzle concurrently cannot race a hint unlock.
    let unlockedByName = user.name || user.email?.split("@")[0] || "Teammate";
    try {
      await prisma.$transaction(async (tx) => {
        if (!isValidEntityId(teamId)) {
          throw new Error("Invalid team identifier format");
        }
        await tx.$queryRaw`SELECT id FROM "Team" WHERE id = ${teamId} FOR UPDATE`;

        const solvedInTx = await tx.submission.findFirst({
          where: { teamId, puzzleId: hint.puzzleId, isCorrect: true },
          select: { id: true },
        });
        if (solvedInTx) {
          throw new Error("PUZZLE_ALREADY_SOLVED");
        }

        const existingInTx = await tx.teamHintUnlock.findUnique({
          where: { teamId_hintId: { teamId, hintId: hint.id } },
          include: { unlockedBy: { select: { name: true, email: true } } },
        });
        if (existingInTx) {
          unlockedByName =
            existingInTx.unlockedBy?.name ||
            existingInTx.unlockedBy?.email?.split("@")[0] ||
            "Teammate";
          throw new Error("HINT_ALREADY_UNLOCKED");
        }

        await tx.teamHintUnlock.create({
          data: {
            teamId,
            hintId: hint.id,
            unlockedById: userId,
          },
        });

        const teamRow = await tx.team.findUnique({
          where: { id: teamId },
          select: { isFrozen: true },
        });
        if (!teamRow?.isFrozen) {
          await tx.team.update({
            where: { id: teamId },
            data: { isFrozen: true },
          });
          await tx.joinRequest.deleteMany({
            where: { teamId },
          });
        }
      });
    } catch (unlockErr) {
      if (unlockErr instanceof Error && unlockErr.message === "PUZZLE_ALREADY_SOLVED") {
        return {
          success: false,
          error: "This puzzle is already solved by your team! Hints can no longer be unlocked.",
        };
      }
      if (unlockErr instanceof Error && unlockErr.message === "HINT_ALREADY_UNLOCKED") {
        return {
          success: true,
          hintContent: hint.content,
          penalty: hint.penaltyPoints,
          unlockedByName,
        };
      }
      if (
        typeof unlockErr === "object" &&
        unlockErr !== null &&
        "code" in unlockErr &&
        (unlockErr as { code?: string }).code === "P2002"
      ) {
        const concurrent = await prisma.teamHintUnlock.findFirst({
          where: { teamId, hintId: hint.id },
          include: { unlockedBy: { select: { name: true, email: true } } },
        });
        return {
          success: true,
          hintContent: hint.content,
          penalty: hint.penaltyPoints,
          unlockedByName: concurrent?.unlockedBy?.name || concurrent?.unlockedBy?.email?.split("@")[0] || "Teammate",
        };
      }
      throw unlockErr;
    }

    invalidateLeaderboardCache();
    await invalidateTeamDashboardCache(teamId);
    revalidatePath("/hunt");
    revalidatePath("/dashboard");
    revalidatePath("/leaderboard");

    return {
      success: true,
      hintContent: hint.content,
      penalty: hint.penaltyPoints,
      unlockedByName,
    };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Failed to unlock hint.";
    return { success: false, error: message };
  }
}

/**
 * Creates an in-app support desk ticket.
 */
export async function createSupportTicketAction(
  puzzleId: string,
  category: "AMBIGUITY" | "ASSET_GLITCH" | "REQUEST_DIRECT_CLUE",
  message: string
): Promise<{ success: boolean; error?: string }> {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return { success: false, error: "Unauthorized. Please sign in." };
    }

    if (!isValidEntityId(puzzleId)) {
      return { success: false, error: "Invalid puzzle identifier." };
    }

    const VALID_CATEGORIES = ["AMBIGUITY", "ASSET_GLITCH", "REQUEST_DIRECT_CLUE"] as const;
    if (!category || !VALID_CATEGORIES.includes(category as (typeof VALID_CATEGORIES)[number])) {
      return { success: false, error: "Invalid ticket category." };
    }

    // Verify support desk is currently enabled in SystemConfig and competition is active
    const config = await getEffectiveSystemConfig().catch(() => null);
    if (config && config.supportFeatureEnabled === false) {
      return { success: false, error: "Support desk is currently disabled by organizers." };
    }

    const compState = config?.competitionState ?? "UPCOMING";
    if (compState !== "LIVE" && compState !== "FROZEN") {
      return {
        success: false,
        error: `Support tickets cannot be submitted while competition is ${compState}.`,
      };
    }

    const user = await getAuthoritativeUser(session);

    if (!user) return { success: false, error: "User profile not found. Please sign in again." };
    if (!user.teamId || !user.team) return { success: false, error: "You must be part of a team to submit a ticket." };

    const puzzle = await prisma.puzzle.findUnique({ where: { id: puzzleId } });
    if (!puzzle) return { success: false, error: "Puzzle not found." };

    // Prevent filing tickets for puzzles the team hasn't reached yet
    const precedingUnsolved = await prisma.puzzle.count({
      where: {
        orderIndex: { lt: puzzle.orderIndex },
        submissions: {
          none: { teamId: user.teamId, isCorrect: true },
        },
      },
    });
    if (precedingUnsolved > 0) {
      return { success: false, error: "Cannot submit support tickets for locked puzzles." };
    }

    if (typeof message !== "string") {
      return { success: false, error: "Ticket message must be text." };
    }

    const cleanMessage = stripDangerousChars(message).trim();
    if (!cleanMessage || cleanMessage.length < 2) {
      return { success: false, error: "Please provide a message describing your question or issue." };
    }
    if (cleanMessage.length > 2000) {
      return { success: false, error: "Ticket message cannot exceed 2000 characters." };
    }

    // Rate limiting: max 5 OPEN tickets per team and 30-second cooldown
    const OPEN_TICKET_LIMIT = 5;
    const pendingTickets = await prisma.supportTicket.count({
      where: { teamId: user.teamId, status: "OPEN" },
    });

    if (pendingTickets >= OPEN_TICKET_LIMIT) {
      return {
        success: false,
        error: "Your team has reached the maximum number of open tickets (5). Please await responses before filing new tickets.",
      };
    }

    const ticketThrottleKey = `throttle:ticket:${user.teamId}`;
    try {
      const ticketIncr = await redis.incr(ticketThrottleKey);
      if (ticketIncr === 1) {
        await redis.expire(ticketThrottleKey, 30);
      } else {
        return {
          success: false,
          error: "Please wait 30 seconds before submitting another ticket.",
        };
      }
    } catch {
      // Fallback to database check below
    }

    const recentTicket = await prisma.supportTicket.findFirst({
      where: {
        teamId: user.teamId,
        createdAt: { gte: new Date(Date.now() - 30 * 1000) },
      },
      select: { id: true },
    });

    if (recentTicket) {
      return {
        success: false,
        error: "Please wait 30 seconds before submitting another ticket.",
      };
    }

    await prisma.supportTicket.create({
      data: {
        teamId: user.teamId,
        userId: user.id,
        puzzleId: puzzle.id,
        category,
        message: cleanMessage,
      },
    });

    revalidatePath("/hunt");
    revalidatePath("/admin");
    return { success: true };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Failed to submit ticket.";
    return { success: false, error: message };
  }
}
