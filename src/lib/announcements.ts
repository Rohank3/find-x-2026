import { prisma } from "@/lib/prisma";

type ActiveAnnouncements = Awaited<ReturnType<typeof fetchActiveAnnouncementsFromDb>>;

interface CachedAnnouncements {
  timestamp: number;
  data: ActiveAnnouncements;
}

let announcementsMemCache: CachedAnnouncements | null = null;
const ANNOUNCEMENTS_MEM_TTL_MS = 60000;

export function invalidateAnnouncementsCache() {
  announcementsMemCache = null;
}

/**
 * Clean up expired announcements (self-deletion after X days).
 * This ensures announcements that passed their retention period are deleted from the database.
 */
export async function purgeExpiredAnnouncements() {
  try {
    const now = new Date();
    await prisma.announcement.deleteMany({
      where: {
        expiresAt: {
          lte: now,
        },
      },
    });
    invalidateAnnouncementsCache();
  } catch (err) {
    console.error("[Announcements] Failed to purge expired announcements:", err);
  }
}

async function fetchActiveAnnouncementsFromDb() {
  const now = new Date();
  return prisma.announcement.findMany({
    where: {
      expiresAt: {
        gt: now,
      },
    },
    orderBy: {
      createdAt: "desc",
    },
    select: {
      id: true,
      message: true,
      retentionDays: true,
      expiresAt: true,
      createdAt: true,
      createdBy: {
        select: {
          name: true,
        },
      },
    },
  });
}

/**
 * Fetches all currently active announcements, ordered newest to oldest (stacked).
 * Leverages in-memory cache with instant invalidation to eliminate redundant DB calls.
 */
export async function getActiveAnnouncements() {
  if (announcementsMemCache && Date.now() - announcementsMemCache.timestamp < ANNOUNCEMENTS_MEM_TTL_MS) {
    return announcementsMemCache.data;
  }
  const data = await fetchActiveAnnouncementsFromDb();
  announcementsMemCache = { timestamp: Date.now(), data };
  return data;
}
