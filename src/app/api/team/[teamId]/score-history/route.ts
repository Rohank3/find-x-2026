import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { getServerSession } from 'next-auth';
import { authOptions, getAuthoritativeUser, isOrganizerEmail } from '@/lib/auth';
import { isValidEntityId } from '@/lib/utils';
import { getEffectiveSystemConfig } from '@/lib/competition';
import { formatStudentBranch } from '@/lib/email';
import { invalidateLeaderboardCache } from '@/lib/scoring';
import { computeLedger } from '@/lib/ledger';
 
export const dynamic = 'force-dynamic';

export async function GET(request: Request, { params }: { params: Promise<{ teamId: string }> }) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { teamId } = await params;
    
    if (!isValidEntityId(teamId)) {
      return NextResponse.json({ error: 'Invalid team ID format' }, { status: 400 });
    }

    const dbUser = await getAuthoritativeUser(session);
    if (!dbUser) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const isOrganizer = dbUser.role === 'ORGANIZER' && isOrganizerEmail(dbUser.email);
    const isTeammate = Boolean(dbUser.teamId && dbUser.teamId === teamId);

    const config = await getEffectiveSystemConfig().catch(() => null);
    const hideTeamNames = config?.hideTeamNames ?? false;
    const showPointHistory = config?.showPointHistory ?? true;

    // Fast-fail: Reject unauthorized queries before database lookup to prevent team ID enumeration
    if (!isOrganizer && !isTeammate) {
      if ((config?.competitionState ?? 'UPCOMING') === 'UPCOMING') {
        return NextResponse.json(
          { error: 'Score history is not accessible before the competition begins.' },
          { status: 403, headers: { 'Vary': 'Cookie', 'Cache-Control': 'private, no-cache, no-store' } }
        );
      }
      if (!showPointHistory) {
        return NextResponse.json(
          { error: 'Public score breakdown is disabled by the administrator.' },
          { status: 403 }
        );
      }
      if (hideTeamNames) {
        return NextResponse.json(
          { error: 'Score history for individual teams is hidden while anonymous mode is active.' },
          { status: 403 }
        );
      }
    }

    const team = await prisma.team.findUnique({
      where: { id: teamId },
      select: {
        id: true,
        name: true,
        batchTier: true,
        members: {
          select: {
            id: true,
            name: true,
            email: true,
            branch: true,
            batchYear: true,
          },
        },
      },
    });

    if (!team) {
      // Self-healing: if an inspected team no longer exists in PostgreSQL,
      // the leaderboard cache holds a stale snapshot. Flush the cache in the background.
      invalidateLeaderboardCache();
      return NextResponse.json({ error: 'Team not found' }, { status: 404 });
    }

    if (!isOrganizer && (config?.competitionState ?? 'UPCOMING') === 'UPCOMING') {
      return NextResponse.json(
        {
          teamId: team.id,
          teamName: team.name,
          batchTier: team.batchTier,
          totalScore: 0,
          totalGained: 0,
          totalPenalties: 0,
          totalAdjustments: 0,
          members: team.members,
          isOrganizer,
          pointHistory: [],
        },
        {
          headers: { 'Vary': 'Cookie', 'Cache-Control': 'private, no-cache, no-store' },
        }
      );
    }
    
    const isAnon = hideTeamNames && !isOrganizer && !isTeammate;
    const teamName = isAnon ? 'Anonymous Squad' : team.name;

    const isFrozen = config?.competitionState === 'FROZEN';
    const effectiveFreezeTime = config?.freezeTime ?? new Date();
    const freezeFilter = isFrozen && !isOrganizer && !isTeammate ? effectiveFreezeTime : null;

    const [submissions, hintUnlocks, adjustments] = await Promise.all([
      prisma.submission.findMany({
        where: {
          teamId,
          isCorrect: true,
          ...(freezeFilter ? { createdAt: { lte: freezeFilter } } : {}),
        },
        select: {
          id: true,
          pointsAwarded: true,
          createdAt: true,
          puzzle: { select: { title: true, orderIndex: true, basePoints: true } },
        },
      }),
      prisma.teamHintUnlock.findMany({
        where: {
          teamId,
          ...(freezeFilter ? { unlockedAt: { lte: freezeFilter } } : {}),
        },
        select: {
          id: true,
          unlockedAt: true,
          unlockedBy: { select: { name: true } },
          hint: {
            select: {
              orderIndex: true,
              penaltyPoints: true,
              puzzle: { select: { title: true, orderIndex: true } },
            },
          },
        },
      }),
      prisma.scoreAdjustment.findMany({
        where: {
          teamId,
          ...(freezeFilter ? { createdAt: { lte: freezeFilter } } : {}),
        },
        select: {
          id: true,
          amount: true,
          reason: true,
          createdAt: true,
          createdBy: { select: { name: true } },
        },
      }),
    ]);

    const canSeePrivateDetails = isOrganizer || isTeammate;

    const ledger = computeLedger(
      {
        submissions,
        hintUnlocks,
        scoreAdjustments: adjustments,
      },
      {
        resolveHintAuthor: (actor) =>
          canSeePrivateDetails ? actor?.name || 'Teammate' : 'Teammate',
        formatSolveTitle: (puzzle) => {
          if (!puzzle) return 'Solved Puzzle';
          return canSeePrivateDetails
            ? `Solved ${puzzle.title}`
            : `Solved Puzzle #${puzzle.orderIndex}`;
        },
        formatHintTitle: (hint, authorName) => {
          const puzzleTitle = !hint?.puzzle
            ? 'Puzzle'
            : canSeePrivateDetails
              ? hint.puzzle.title
              : `Puzzle #${hint.puzzle.orderIndex}`;
          return `Hint used for ${puzzleTitle} (by ${authorName})`;
        },
        formatAdjustmentTitle: (adj, authorName) => {
          if (!canSeePrivateDetails) {
            return adj.amount >= 0 ? 'Bonus Points Awarded' : 'Score Penalty Imposed';
          }
          return `${adj.reason} (by ${authorName})`;
        },
      }
    );

    const pointHistory = ledger.pointHistory.map((event) => ({
      type:
        event.type === 'ORGANIZER_BONUS'
          ? ('BONUS' as const)
          : event.type === 'ORGANIZER_PENALTY'
            ? ('PENALTY' as const)
            : event.type,
      amount: event.amount,
      description: event.title,
      timestamp: event.timestamp,
      scoreAfter: event.scoreAfter,
    }));

    const members = canSeePrivateDetails
      ? team.members.map((m) => ({
          id: m.id,
          name: m.name,
          email: m.email,
          branch: team.batchTier === "OTHER" ? "" : formatStudentBranch(m.branch, m.email),
          batchYear: team.batchTier === "OTHER" ? 0 : m.batchYear,
        }))
      : [];

    return NextResponse.json(
      {
        teamId: isAnon ? 'anon-squad' : team.id,
        teamName,
        batchTier: team.batchTier,
        totalScore: ledger.summary.score,
        totalGained: ledger.summary.totalGained,
        totalPenalties: ledger.summary.totalPenalties,
        totalAdjustments: ledger.summary.totalAdjustments,
        members,
        isOrganizer,
        pointHistory,
      },
      {
        headers: {
          'Cache-Control': 'private, no-cache, no-store',
          'Vary': 'Cookie',
        },
      }
    );
  } catch (error) {
    console.error('Failed to fetch score history:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
