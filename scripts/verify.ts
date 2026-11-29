import fs from "fs";
import path from "path";
import {
  IIITL_EMAIL_REGEX,
  IIITL_ANY_EMAIL_REGEX,
  parseIIITLEmail,
  isOrganizerEmail,
} from "../src/lib/email";
import {
  normalizeAnswer,
  stripDangerousChars,
  sanitizeTeamName,
  isValidSafeUrl,
  isValidEntityId,
} from "../src/lib/utils";
import { computeLedger } from "../src/lib/ledger";
import { detectAssetTypeAndExt } from "../src/lib/storage";
import {
  recordWrongAttempt,
  checkLockout,
  clearAttemptsOnSuccess,
  manualAdminUnlock,
  getActiveLockouts,
} from "../src/lib/lockout";
import { redis } from "../src/lib/redis";

interface CheckResult {
  suite: string;
  name: string;
  passed: boolean;
  details: string;
}

const results: CheckResult[] = [];
const ROOT_DIR = path.resolve(__dirname, "..");
const SRC_DIR = path.join(ROOT_DIR, "src");

function record(suite: string, name: string, passed: boolean, details: string): void {
  results.push({ suite, name, passed, details });
  const icon = passed ? "PASS" : "FAIL";
  console.log(`[${icon}] [${suite}] ${name}: ${details}`);
}

function readSrc(relPath: string): string {
  return fs.readFileSync(path.join(ROOT_DIR, relPath), "utf8");
}

function listFilesRecursive(dir: string, exts: Set<string>): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listFilesRecursive(full, exts));
    } else if (entry.isFile() && exts.has(path.extname(entry.name).toLowerCase())) {
      out.push(full);
    }
  }
  return out;
}

// ============================================================================
// 1. IDENTITY, EMAIL REGEX & ORGANIZER WHITELIST
// ============================================================================
function runIdentitySuite(): void {
  const suite = "Identity";
  const prevAdminEmails = process.env.ADMIN_EMAILS;

  try {
    const emailCases = [
      { email: "test@gmail.com", validBtech: false, validAny: false },
      { email: "fake@iiit.ac.in", validBtech: false, validAny: false },
      { email: "lcs2026042@gmail.com", validBtech: false, validAny: false },
      { email: "lme2026042@iiitl.ac.in", validBtech: false, validAny: true },
      { email: "lcs2022042@iiitl.ac.in", validBtech: false, validAny: true },
      { email: "lcs2027042@iiitl.ac.in", validBtech: false, validAny: true },
      { email: "lcs2026042@iiitl.ac.in", validBtech: true, validAny: true },
      { email: "lit2024099@iiitl.ac.in", validBtech: true, validAny: true },
      { email: "lci2025001@iiitl.ac.in", validBtech: true, validAny: true },
      { email: "lcb2023120@iiitl.ac.in", validBtech: true, validAny: true },
    ];

    const regexFailures = emailCases.filter(
      (c) =>
        IIITL_EMAIL_REGEX.test(c.email) !== c.validBtech ||
        IIITL_ANY_EMAIL_REGEX.test(c.email) !== c.validAny
    );
    record(
      suite,
      "IIITL domain & B.Tech regex enforcement",
      regexFailures.length === 0,
      regexFailures.length === 0
        ? `All ${emailCases.length} domain/batch cases matched`
        : `Mismatches: ${regexFailures.map((f) => f.email).join(", ")}`
    );

    process.env.ADMIN_EMAILS = "lead@iiitl.ac.in, coorg@iiitl.ac.in";

    const fresher = parseIIITLEmail("LCS2026001@iiitl.ac.in");
    const senior = parseIIITLEmail("lci2024042@iiitl.ac.in");
    const other = parseIIITLEmail("mtech202501@iiitl.ac.in");
    const adminAsMeta = parseIIITLEmail("lead@iiitl.ac.in");
    const nonString = parseIIITLEmail(12345 as unknown as string);

    const metaOk =
      fresher?.branch === "CS" &&
      fresher.batchYear === 2026 &&
      fresher.batchTier === "FIRST_YEAR" &&
      fresher.isFirstYear === true &&
      senior?.branch === "AI" &&
      senior.batchYear === 2024 &&
      senior.batchTier === "SENIOR" &&
      senior.isFirstYear === false &&
      other?.batchTier === "OTHER" &&
      other.isFirstYear === false &&
      adminAsMeta === null &&
      nonString === null;

    record(
      suite,
      "Batch tier & branch extraction",
      metaOk,
      metaOk
        ? "FIRST_YEAR (CS), SENIOR (AI), OTHER, organizer exclusion, and type guard verified"
        : "Unexpected metadata from parseIIITLEmail"
    );

    const orgOk =
      isOrganizerEmail("LEAD@iiitl.ac.in") &&
      isOrganizerEmail(" coorg@iiitl.ac.in ") &&
      !isOrganizerEmail("lcs2026001@iiitl.ac.in") &&
      !isOrganizerEmail(null);

    record(
      suite,
      "Organizer whitelist matching",
      orgOk,
      orgOk ? "Case-insensitive trimmed ADMIN_EMAILS matching verified" : "isOrganizerEmail mismatch"
    );
  } finally {
    if (prevAdminEmails === undefined) {
      delete process.env.ADMIN_EMAILS;
    } else {
      process.env.ADMIN_EMAILS = prevAdminEmails;
    }
  }
}

// ============================================================================
// 2. INPUT SANITIZATION, ANSWER NORMALIZATION & URL SAFETY
// ============================================================================
function runSanitizationSuite(): void {
  const suite = "Sanitization";

  const answerCases: Array<[unknown, string]> = [
    ["Steve Jobs", "stevejobs"],
    ["  Mònkey D. Lùffy! ", "monkeydluffy"],
    ["Alan-Turing_1912", "alanturing1912"],
    ["１２３ VOYAGER #1?!", "123voyager1"],
    [null, ""],
    ["a".repeat(600), "a".repeat(500)],
  ];
  const ansOk = answerCases.every(([input, expected]) => normalizeAnswer(input) === expected);
  record(
    suite,
    "normalizeAnswer (NFKD, diacritics, 500-char bound)",
    ansOk,
    ansOk ? `All ${answerCases.length} normalization cases passed` : "Answer normalization mismatch"
  );

  const dirty = "Hello\u0000World\u200B\u202E!\x07";
  const cleaned = stripDangerousChars(dirty);
  record(
    suite,
    "stripDangerousChars removes null/zero-width/BiDi/control chars",
    cleaned === "HelloWorld!",
    `Result="${cleaned}"`
  );

  const teamChecks = [
    sanitizeTeamName("Straw Hats").valid === true,
    sanitizeTeamName("  Black   Beard_2  ").name === "Black Beard_2",
    sanitizeTeamName("__proto__").valid === false,
    sanitizeTeamName("constructor").valid === false,
    sanitizeTeamName("admin").valid === false,
    sanitizeTeamName("ab").valid === false,
    sanitizeTeamName("a".repeat(31)).valid === false,
    sanitizeTeamName("-BadStart").valid === false,
    sanitizeTeamName(123).valid === false,
  ];
  record(
    suite,
    "sanitizeTeamName prototype & boundary checks",
    teamChecks.every(Boolean),
    teamChecks.every(Boolean)
      ? "Reserved names, prototype keys, bounds, and regex enforced"
      : "Team name sanitizer failed a check"
  );

  const urlChecks = [
    isValidSafeUrl("https://example.supabase.co/storage/v1/object/public/a/b.webp") === true,
    isValidSafeUrl("/api/media/evidence-0123456789abcdef0123456789abcdef.webp") === true,
    isValidSafeUrl("javascript:alert(1)") === false,
    isValidSafeUrl("data:text/html,<script>alert(1)</script>") === false,
    isValidSafeUrl("//evil.com/payload") === false,
    isValidSafeUrl("/\\evil.com") === false,
    isValidSafeUrl("/api/../etc/passwd") === false,
  ];
  record(
    suite,
    "isValidSafeUrl rejects XSS, protocol-relative & traversal URLs",
    urlChecks.every(Boolean),
    urlChecks.every(Boolean) ? "All safe/unsafe URL vectors passed" : "Unsafe URL vector slipped through"
  );

  const idChecks = [
    isValidEntityId("cm12345abcde") === true,
    isValidEntityId("team_alpha-01") === true,
    isValidEntityId("abc") === false,
    isValidEntityId("bad/id") === false,
    isValidEntityId("a".repeat(65)) === false,
    isValidEntityId(null) === false,
  ];
  record(
    suite,
    "isValidEntityId format guard",
    idChecks.every(Boolean),
    idChecks.every(Boolean) ? "Entity ID regex bounds verified" : "Entity ID guard mismatch"
  );
}

// ============================================================================
// 3. SCORING LEDGER & NEGATIVE NET POINTS
// ============================================================================
function runLedgerSuite(): void {
  const suite = "Scoring";

  const t0 = new Date("2026-11-01T10:00:00Z");
  const t1 = new Date("2026-11-01T10:05:00Z");
  const t2 = new Date("2026-11-01T10:10:00Z");
  const t3 = new Date("2026-11-01T10:15:00Z");
  const t4 = new Date("2026-11-01T10:20:00Z");

  // Scenario: two 60-pt hints unlocked BEFORE solving a 100-pt puzzle (-20 net),
  // plus a 25-pt hint on an unsolved puzzle, plus a +50 organizer bonus.
  const ledger = computeLedger(
    {
      submissions: [
        {
          id: "sub1",
          createdAt: t2,
          pointsAwarded: -20,
          puzzle: { orderIndex: 1, title: "Harbor", basePoints: 100 },
        },
      ],
      hintUnlocks: [
        {
          id: "hu1",
          unlockedAt: t0,
          hint: { orderIndex: 1, penaltyPoints: 60, puzzle: { orderIndex: 1, title: "Harbor" } },
          unlockedBy: { name: "Alice", email: "lcs2026001@iiitl.ac.in" },
        },
        {
          id: "hu2",
          unlockedAt: t1,
          hint: { orderIndex: 2, penaltyPoints: 60, puzzle: { orderIndex: 1, title: "Harbor" } },
          unlockedBy: { name: null, email: "lcs2026002@iiitl.ac.in" },
        },
        {
          id: "hu3",
          unlockedAt: t4,
          hint: { orderIndex: 1, penaltyPoints: 25, puzzle: { orderIndex: 2, title: "Pass" } },
          unlockedBy: { name: "Bob", email: "lcs2026003@iiitl.ac.in" },
        },
      ],
      scoreAdjustments: [
        {
          id: "adj1",
          amount: 50,
          reason: "Bug compensation",
          createdAt: t3,
          createdBy: { name: "Lead Org" },
        },
      ],
    },
    {
      resolveHintAuthor: (actor) => actor?.name || actor?.email?.split("@")[0] || "Teammate",
    }
  );

  // Rolling expected: -60 -> -120 -> -20 -> +30 -> +5
  const rollingExpected = [-60, -120, -20, 30, 5];
  const actualRolling = ledger.pointHistory.map((e) => e.scoreAfter);
  const rollingOk =
    rollingExpected.length === actualRolling.length &&
    rollingExpected.every((v, idx) => actualRolling[idx] === v);

  const summaryOk =
    ledger.summary.score === 5 &&
    ledger.summary.totalGained === 100 &&
    ledger.summary.totalPenalties === 145 &&
    ledger.summary.totalAdjustments === 50 &&
    ledger.pointHistory[1]?.authorName === "lcs2026002";

  record(
    suite,
    "computeLedger rolling totals, negative net solve, and pre-solve/unsolved hints",
    rollingOk && summaryOk,
    rollingOk && summaryOk
      ? `Rolling=[${actualRolling.join(", ")}], final score=${ledger.summary.score}`
      : `Unexpected ledger output: rolling=[${actualRolling.join(", ")}], summary=${JSON.stringify(ledger.summary)}`
  );
}

// ============================================================================
// 4. MEDIA MAGIC-BYTE VERIFICATION
// ============================================================================
function runMediaMagicByteSuite(): void {
  const suite = "Media";

  const pdf = Buffer.from("%PDF-1.7\n1 0 obj\n", "ascii");
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const webp = Buffer.from("RIFF\x00\x00\x00\x00WEBP", "ascii");
  const mp3 = Buffer.from("ID3\x04\x00\x00\x00\x00\x00\x00\x00\x00", "ascii");
  const mp4 = Buffer.from("\x00\x00\x00\x18ftypisom\x00\x00", "ascii");
  const m4a = Buffer.from("\x00\x00\x00\x18ftypM4A \x00\x00", "ascii");
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', "utf8");
  const html = Buffer.from("<html><body>xss</body></html>", "utf8");
  const tiny = Buffer.from("tiny");

  const ok =
    detectAssetTypeAndExt(pdf)?.type === "pdf" &&
    detectAssetTypeAndExt(png)?.ext === "png" &&
    detectAssetTypeAndExt(jpg)?.ext === "jpg" &&
    detectAssetTypeAndExt(webp)?.ext === "webp" &&
    detectAssetTypeAndExt(mp3)?.type === "audio" &&
    detectAssetTypeAndExt(mp4)?.type === "video" &&
    detectAssetTypeAndExt(m4a)?.type === "audio" &&
    detectAssetTypeAndExt(svg) === null &&
    detectAssetTypeAndExt(html) === null &&
    detectAssetTypeAndExt(tiny) === null;

  record(
    suite,
    "Magic-byte verification accepts valid formats & blocks SVG/HTML",
    ok,
    ok ? "PDF, PNG, JPG, WebP, MP3, MP4, M4A verified; SVG/HTML/tiny rejected" : "Magic-byte detection failure"
  );
}

// ============================================================================
// 5. CONCURRENT LOCKOUT RACE & TTL SAFETY NET (src/lib/lockout.ts + redis.ts)
// ============================================================================
async function runLockoutRaceSuite(): Promise<void> {
  const suite = "LockoutRace";
  const cfg = { maxAttempts: 5, windowMinutes: 2, lockoutMinutes: 5 };
  const stamp = Date.now();
  const teamId = `verify-team-${stamp}`;
  const puzzleId = `verify-puzzle-${stamp}`;

  await manualAdminUnlock(teamId, puzzleId);

  // 1. 10 concurrent wrong guesses -> counter caps cleanly at 5 and triggers lockout
  const outcomes = await Promise.all(
    Array.from({ length: 10 }, () => recordWrongAttempt(teamId, puzzleId, cfg))
  );
  const maxCounted = Math.max(...outcomes.map((o) => o.attemptsCount));
  const lockEvents = outcomes.filter((o) => o.lockedOutNow).length;
  const activeState = await checkLockout(teamId, puzzleId);

  record(
    suite,
    "Concurrent wrong guesses trip lock at exact threshold",
    maxCounted === cfg.maxAttempts && lockEvents >= 1 && activeState.isLocked && activeState.remainingSeconds > 0,
    `peak=${maxCounted}/${cfg.maxAttempts}, lockedCalls=${lockEvents}, remaining=${activeState.remainingSeconds}s`
  );

  // 2. Active lockout index + pipelined getActiveLockouts()
  const activeLockouts = await getActiveLockouts();
  const foundInIndex = activeLockouts.some((l) => l.teamId === teamId && l.puzzleId === puzzleId);
  record(
    suite,
    "getActiveLockouts resolves active lockout via index + ttlMany",
    foundInIndex,
    foundInIndex ? `Found (${teamId}, ${puzzleId}) in ${activeLockouts.length} active lockout(s)` : "Lockout missing from index"
  );

  // 3. Manual admin unlock clears state
  await manualAdminUnlock(teamId, puzzleId);
  const postUnlock = await checkLockout(teamId, puzzleId);
  record(
    suite,
    "manualAdminUnlock clears lockout",
    !postUnlock.isLocked,
    `isLocked=${postUnlock.isLocked}`
  );

  // 4. TTL safety net: attempts key without TTL gets window TTL re-asserted
  const ttlTeam = `verify-ttl-team-${stamp}`;
  const ttlPuzzle = `verify-ttl-puzzle-${stamp}`;
  await manualAdminUnlock(ttlTeam, ttlPuzzle);
  await recordWrongAttempt(ttlTeam, ttlPuzzle, cfg);
  const attemptsKey = `attempts:${ttlTeam}:${ttlPuzzle}`;
  try {
    const maybePersist = redis as unknown as { persist?: (k: string) => Promise<number> };
    if (typeof maybePersist.persist === "function") {
      await maybePersist.persist(attemptsKey);
    }
  } catch {
    // Ignore when using fallback without persist()
  }
  await recordWrongAttempt(ttlTeam, ttlPuzzle, cfg);
  const ttlAfter = await redis.ttl(attemptsKey);
  const lockAfter = await checkLockout(ttlTeam, ttlPuzzle);
  const ttlOk = ttlAfter > 0 || (ttlAfter === -2 && lockAfter.isLocked);
  record(
    suite,
    "Attempts key retains window TTL (no permanent lockout bug)",
    ttlOk,
    `ttl=${ttlAfter}s`
  );
  await manualAdminUnlock(ttlTeam, ttlPuzzle);

  // 5. Cross-pair isolation + clearAttemptsOnSuccess
  const pairs = Array.from({ length: 3 }, (_, i) => ({
    teamId: `verify-iso-t-${stamp}-${i}`,
    puzzleId: `verify-iso-p-${stamp}-${i}`,
  }));
  await Promise.all(pairs.map((p) => manualAdminUnlock(p.teamId, p.puzzleId)));
  await Promise.all(
    pairs.flatMap((p, idx) =>
      Array.from({ length: idx + 1 }, () => recordWrongAttempt(p.teamId, p.puzzleId, cfg))
    )
  );
  const counts = await Promise.all(
    pairs.map(async (p) => Number((await redis.get(`attempts:${p.teamId}:${p.puzzleId}`)) || "0"))
  );
  await clearAttemptsOnSuccess(pairs[2].teamId, pairs[2].puzzleId);
  const resetNext = await recordWrongAttempt(pairs[2].teamId, pairs[2].puzzleId, cfg);
  const isoOk = counts.join(",") === "1,2,3" && resetNext.attemptsCount === 1;
  record(
    suite,
    "Cross-pair isolation & clearAttemptsOnSuccess reset",
    isoOk,
    `counts=[${counts.join(",")}], postClearNextAttempt=${resetNext.attemptsCount}`
  );
  await Promise.all(pairs.map((p) => manualAdminUnlock(p.teamId, p.puzzleId)));
}

// ============================================================================
// 6. SECURITY, AUTH & CONCURRENCY BOUNDARY INVARIANTS (STATIC SOURCE AUDIT)
// ============================================================================
function runBoundaryInvariantsSuite(): void {
  const suite = "Boundaries";

  // 6.1 Every exported Server Action in admin/actions.ts calls requireOrganizer()
  const adminActions = readSrc("src/app/admin/actions.ts");
  const exportedActions = [...adminActions.matchAll(/export async function (\w+)\(/g)].map((m) => m[1]);
  const unguardedAdminActions: string[] = [];

  for (let i = 0; i < exportedActions.length; i++) {
    const fnName = exportedActions[i];
    const startIdx = adminActions.indexOf(`export async function ${fnName}(`);
    const nextIdx =
      i + 1 < exportedActions.length
        ? adminActions.indexOf(`export async function ${exportedActions[i + 1]}(`)
        : adminActions.length;
    const bodySlice = adminActions.slice(startIdx, nextIdx);
    if (!bodySlice.includes("await requireOrganizer()")) {
      unguardedAdminActions.push(fnName);
    }
  }

  const requireOrgUsesDbAndWhitelist =
    adminActions.includes("getAuthoritativeOrganizer(session)") &&
    readSrc("src/lib/auth.ts").includes('dbUser.role !== "ORGANIZER" || !isOrganizerEmail(dbUser.email)');

  record(
    suite,
    "All admin Server Actions enforce DB + ADMIN_EMAILS requireOrganizer()",
    exportedActions.length > 0 && unguardedAdminActions.length === 0 && requireOrgUsesDbAndWhitelist,
    unguardedAdminActions.length === 0
      ? `Verified ${exportedActions.length} admin actions call requireOrganizer()`
      : `Missing requireOrganizer(): ${unguardedAdminActions.join(", ")}`
  );

  // 6.2 Edge proxy guards protected prefixes & timer mutations
  const proxyCode = readSrc("src/proxy.ts");
  const proxyOk =
    ["/admin", "/dashboard", "/hunt", "/api/admin", "/api/team", "/api/media"].every((p) =>
      proxyCode.includes(`"${p}"`)
    ) &&
    proxyCode.includes('"/api/timer"') &&
    proxyCode.includes("getToken(") &&
    proxyCode.includes('token.role !== "ORGANIZER"') &&
    proxyCode.includes('process.env.NODE_ENV === "production"');

  record(
    suite,
    "src/proxy.ts Edge route & role gating",
    proxyOk,
    proxyOk ? "Protected prefixes, timer mutations, and prod preview block verified" : "Proxy gating drift detected"
  );

  // 6.3 Hunt solve & hint concurrency + negative net points + anti-oracle order
  const huntActions = readSrc("src/app/hunt/actions.ts");
  const solveForUpdateCount = (huntActions.match(/FOR UPDATE/g) || []).length;
  const checkLockoutIdx = huntActions.indexOf("await checkLockout(");
  const alreadySolvedIdx = huntActions.indexOf("const alreadySolved = await prisma.submission.findFirst");
  const prevSolvedIdx = huntActions.indexOf("const prevSolved = await prisma.submission.findFirst");
  const huntOk =
    solveForUpdateCount >= 2 &&
    alreadySolvedIdx !== -1 &&
    prevSolvedIdx !== -1 &&
    checkLockoutIdx > prevSolvedIdx &&
    huntActions.includes("netPoints = puzzle.basePoints - totalPenalty;");

  record(
    suite,
    "Hunt actions FOR UPDATE locking, anti-oracle order & net points",
    huntOk,
    huntOk
      ? `Verified ${solveForUpdateCount} Team FOR UPDATE locks, pre-lockout progression guard, and negative net points support`
      : "Hunt concurrency or anti-oracle invariant broken"
  );

  // 6.4 Dashboard team formation Serializable invariants & zero-kick policy
  const dashActions = readSrc("src/app/dashboard/actions.ts");
  const serializableCalls = (dashActions.match(/await runSerializableTransaction\(/g) || []).length;
  const noKick = !/function\s+kick/i.test(dashActions) && dashActions.includes("voluntaryLeaveTeamAction");
  const crossBatchGuarded =
    dashActions.includes("user.batchTier !== team.batchTier") &&
    dashActions.includes("candidate.batchTier !== team.batchTier");

  record(
    suite,
    "Team roster Serializable transactions, zero-kick & batch isolation",
    serializableCalls >= 3 && noKick && crossBatchGuarded,
    `Serializable tx count=${serializableCalls}, noKick=${noKick}, crossBatchGuarded=${crossBatchGuarded}`
  );

  // 6.5 Media route progression gate & private headers
  const mediaRoute = readSrc("src/app/api/media/[filename]/route.ts");
  const mediaOk =
    mediaRoute.includes("VALID_FILENAME_REGEX") &&
    mediaRoute.includes("getAuthoritativeUser(session)") &&
    mediaRoute.includes("precedingUnsolved") &&
    mediaRoute.includes('"Cache-Control": "private') &&
    mediaRoute.includes('"Vary": "Cookie"') &&
    !mediaRoute.includes("Access-Control-Allow-Origin");

  record(
    suite,
    "/api/media/[filename] progression gate & cache isolation",
    mediaOk,
    mediaOk ? "Auth, progression count, private Cache-Control, and Vary: Cookie enforced" : "Media gate drift detected"
  );

  // 6.6 Leaderboard ETag viewer scoping & PII redaction
  const lbRoute = readSrc("src/app/api/leaderboard/route.ts");
  const scoringCode = readSrc("src/lib/scoring.ts");
  const announcementsCode = readSrc("src/lib/announcements.ts");
  const lbOk =
    lbRoute.includes('viewerScope = isAdmin ? "admin" : (data.hideTeamNames ? "anon" : "public")') &&
    lbRoute.includes("getAuthoritativeOrganizer(session)") &&
    lbRoute.includes('"Vary", "Cookie"') &&
    lbRoute.includes("private, no-cache, no-store, must-revalidate") &&
    scoringCode.includes("sanitizeForPublic") &&
    !announcementsCode.includes("email: true");

  record(
    suite,
    "Leaderboard ETag scoping & PII isolation",
    lbOk,
    lbOk ? "Viewer-scoped ETags, private admin headers, and PII stripping verified" : "Leaderboard cache/PII check failed"
  );

  // 6.7 Global dangerous-sink scan across src/
  const srcFiles = listFilesRecursive(SRC_DIR, new Set([".ts", ".tsx"]));
  const dangerousPatterns: Array<{ label: string; regex: RegExp }> = [
    { label: "$queryRawUnsafe", regex: /\$queryRawUnsafe/ },
    { label: "$executeRawUnsafe", regex: /\$executeRawUnsafe/ },
    { label: "dangerouslySetInnerHTML", regex: /dangerouslySetInnerHTML/ },
    { label: "document.write", regex: /document\.write\s*\(/ },
    { label: "child_process", regex: /from\s+["'](?:node:)?child_process["']/ },
  ];

  const sinkHits: string[] = [];
  for (const filePath of srcFiles) {
    const content = fs.readFileSync(filePath, "utf8");
    for (const pat of dangerousPatterns) {
      if (pat.regex.test(content)) {
        sinkHits.push(`${pat.label} in ${path.relative(ROOT_DIR, filePath)}`);
      }
    }
  }

  record(
    suite,
    "Zero unsafe SQL/XSS/process sinks across src/",
    sinkHits.length === 0,
    sinkHits.length === 0
      ? `Scanned ${srcFiles.length} source files cleanly`
      : `Found sinks: ${sinkHits.join("; ")}`
  );

  // 6.8 Client media viewers enforce isValidSafeUrl
  const viewerPaths = [
    "src/components/hunt/ForensicImageViewer.tsx",
    "src/components/hunt/AudioVisualizer.tsx",
    "src/components/hunt/SecureVideoPlayer.tsx",
    "src/components/hunt/SecurePdfViewer.tsx",
    "src/components/leaderboard/WantedPosterGrid.tsx",
  ];
  const unsafeViewers = viewerPaths.filter((p) => !readSrc(p).includes("isValidSafeUrl("));
  record(
    suite,
    "Media viewers & poster grid validate URLs with isValidSafeUrl()",
    unsafeViewers.length === 0,
    unsafeViewers.length === 0
      ? `All ${viewerPaths.length} components enforce isValidSafeUrl`
      : `Missing isValidSafeUrl in: ${unsafeViewers.join(", ")}`
  );
}

// ============================================================================
// 7. OPTIONAL LIVE INFRA DIAGNOSTICS (--live)
// ============================================================================
async function runLiveDiagnostics(): Promise<void> {
  const suite = "LiveInfra";
  console.log("\n--- Running Live Neon + Upstash Diagnostics (--live) ---");

  const [{ prisma }, { getLeaderboardData }] = await Promise.all([
    import("../src/lib/prisma"),
    import("../src/lib/scoring"),
  ]);

  try {
    await prisma.$queryRaw`SELECT 1`;
    const [config, usersCount, teamsCount, puzzlesCount, submissionsCount, ticketsCount] =
      await Promise.all([
        prisma.systemConfig.findUnique({ where: { id: "default" } }),
        prisma.user.count(),
        prisma.team.count(),
        prisma.puzzle.count(),
        prisma.submission.count(),
        prisma.supportTicket.count(),
      ]);

    record(
      suite,
      "Neon Postgres connectivity & entity summary",
      true,
      `state=${config?.competitionState ?? "NONE"}, users=${usersCount}, teams=${teamsCount}, puzzles=${puzzlesCount}, submissions=${submissionsCount}, tickets=${ticketsCount}`
    );

    const lb = await getLeaderboardData(undefined, false);
    record(
      suite,
      "Public leaderboard snapshot check",
      Array.isArray(lb.entries),
      `entries=${lb.entries.length}, isFrozen=${lb.isFrozen}, hideTeamNames=${lb.hideTeamNames}`
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    record(suite, "Neon Postgres connectivity", false, msg);
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }

  try {
    const pong = await redis.ping();
    const keys = await redis.scan("*");
    const prefixCounts = new Map<string, number>();
    for (const k of keys) {
      const prefix = k.split(":")[0] || k;
      prefixCounts.set(prefix, (prefixCounts.get(prefix) ?? 0) + 1);
    }
    const breakdown = Array.from(prefixCounts.entries())
      .map(([k, v]) => `${k}:${v}`)
      .join(", ");

    record(
      suite,
      "Redis / Upstash ping & key prefix summary",
      pong === "PONG",
      `ping=${pong}, sampledKeys=${keys.length}${breakdown ? ` (${breakdown})` : ""}`
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    record(suite, "Redis / Upstash connectivity", false, msg);
  }
}

async function main(): Promise<void> {
  const isLive = process.argv.includes("--live");

  console.log("===============================================================================");
  console.log(`FIND X Unified Verification Suite (${isLive ? "OFFLINE + LIVE" : "OFFLINE / CI MODE"})`);
  console.log("===============================================================================\n");

  runIdentitySuite();
  runSanitizationSuite();
  runLedgerSuite();
  runMediaMagicByteSuite();
  await runLockoutRaceSuite();
  runBoundaryInvariantsSuite();

  if (isLive) {
    await runLiveDiagnostics();
  }

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;

  console.log("\n===============================================================================");
  console.log(`SUMMARY: ${passed}/${results.length} checks passed, ${failed} failed`);
  console.log("===============================================================================");

  if (failed > 0) {
    process.exitCode = 1;
  }
}

main()
  .catch((err) => {
    console.error("Unhandled verification error:", err);
    process.exitCode = 1;
  })
  .finally(() => {
    // ResilientCacheClient keeps an ioredis reconnect loop alive; exit explicitly.
    process.exit(process.exitCode ?? 0);
  });
