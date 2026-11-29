# FIND X — Next-Gen Cryptic Hunt & Puzzle Platform
**Target Institution**: Indian Institute of Information Technology, Lucknow (IIITL)  
**Aesthetic**: Refined Modern Enigma (Tactile Mineral Slate, Lucid Cyan, Precision Amber, Electric Emerald)

---

## Overview
**FIND X** is a high-stakes, competitive, multimedia cryptic hunt platform built with Next.js 16 (App Router, Server Actions, React 19), Prisma ORM, and a custom WebGL GLSL ocean shader. It features a progressive puzzle ladder, progression-gated multimedia clue viewers (audio waveforms, forensic silhouette filters, PDF ciphers, video streaming), anti-brute-force Redis-backed lockouts, dual-tier leaderboards with score breakdown ledgers, and strict domain-driven team management.

---

## Key Invariants & Features

1. **Authentication & Domain Whitelist**:
   - Student B.Tech emails matching `^l(cs|it|ci|cb)20(23|24|25|26)(0\d{2}|\d{3})@iiitl\.ac\.in$` extract branch (`cs`, `it`, `ci`, `cb`), batch year (`2023`-`2026`), roll number, and classify into `FIRST_YEAR` (`2026`) or `SENIOR` (`2023-2025`).
   - All other valid `@iiitl.ac.in` college accounts (`IIITL_ANY_EMAIL_REGEX`) are admitted under the `OTHER` batch tier.
   - Organizers access via `ADMIN_EMAILS` whitelist (`getAuthoritativeOrganizer()` verifies both PostgreSQL role and whitelist membership).
   - Dev Mock Auth mode (`ENABLE_DEV_AUTH="true"` in `development`) is available for local testing without Google OAuth keys.

2. **Decentralized Team Formation & Zero Cross-Batch Mixing**:
   - Squad size: Min 1, Max 3 members.
   - **Zero Cross-Batch Mixing**: `FIRST_YEAR` (`2026`), `SENIOR` (`2023-2025`), and `OTHER` accounts can ONLY form or join squads within their matching `BatchTier`.
   - **Atomic Acceptance**: A user can broadcast up to 5 concurrent join requests. When any squad accepts them in a `Serializable` transaction (with conflict retry), all their other pending requests are atomically purged.
   - **Voluntary Exit Only (NO Kick Option)**: No squad member can kick another. Members can voluntarily exit while the squad is unfrozen (`isFrozen === false`). If a squad reaches 0 members, it automatically disbands.
   - **Competition Roster Freeze**: The moment a squad solves Question 1 or unlocks any hint, `Team.isFrozen` becomes `true` and pending join requests are purged—permanently locking the roster.

3. **Anti-Brute Force Lockout State Machine**:
   - Submissions are evaluated strictly server-side with Unicode NFKD normalization (`normalizeAnswer()`).
   - 5 wrong attempts on a puzzle within 2 minutes triggers a 5-minute cooldown lockout returned via Server Action countdown telemetry (`lockedOut: true`, `remainingSeconds`), plus a 1-second per-team submission throttle.
   - Organizers can manually unlock teams from the Admin console.

4. **Timed Hints with Teammate Attribution**:
   - Hints unlock after configured time delays (anchored to hunt start or previous puzzle solve) and deduct custom penalty points in the team ledger.
   - 2-step confirmation modal warns of point deductions.
   - The platform attributes and broadcasts which squad member authorized the hint unlock.

5. **Dual-Tier Leaderboard & Score Breakdown**:
   - 1st-Year Track (`2026`), Senior Track (`2023-2025`), and Combined `All Crews` podium (including `OTHER` crews), backed by Wanted Posters, paginated Fleet Ledger, and per-team score history breakdown modal.
   - Leaderboard Freeze toggle: Organizers can freeze the public board during final hours while squads still view their own live progress privately.

6. **Interactive WebGL Ocean Hero & Perspective Title**:
   - Hardware-accelerated raw WebGL GLSL fragment shader ocean backdrop (`LiveOceanHero`) paired with a Framer Motion 3D cursor-tilting title (`ThreeDTitle`).

---

## Tech Stack (100% Free-Tier Architecture)
- **Frontend & Framework**: Next.js 16 (App Router, Server Actions, React 19, TypeScript Strict Mode)
- **Styling & Graphics**: Tailwind CSS v4, Framer Motion, Canvas Confetti, raw WebGL GLSL shaders
- **Database & ORM**: PostgreSQL via Prisma 6 (Neon/Supabase or local Docker)
- **Cache & Rate-Limiting**: Redis / Upstash via `ioredis` (with built-in resilient in-memory fallback)
- **Auth**: NextAuth.js v4 (Google OAuth + Dev Mock provider)
- **Media Storage**: Triple-fallback storage (`local` private directory, PostgreSQL `MediaFile`, or S3/R2) served behind progression-gated `/api/media/[filename]` HTTP Range streaming

---

## Getting Started

### 1. Environment Configuration
Copy `.env.example` to `.env`:
```bash
cp .env.example .env
```

### 2. Local Database & Redis (Optional via Docker)
To run local PostgreSQL and Redis containers:
```bash
docker compose up -d
```
Alternatively, connect your free-tier Neon/Supabase PostgreSQL and Upstash Redis connection strings in `.env`.

### 3. Generate Prisma Client & Run Migrations
```bash
npx prisma generate
npx prisma db push
npx tsx prisma/seed.ts
```

### 4. Run Development Server
```bash
npm run dev
```
Open [http://localhost:3000](http://localhost:3000) in your browser.

---

## Available Scripts

- `npm run dev`: Launch development server with hot reloading at `http://localhost:3000`.
- `npm run build`: Compile and optimize application for production (standalone mode).
- `npm run start`: Launch compiled standalone production server.
- `npm run lint`: Run ESLint static analysis across all TypeScript/React files.

---

## Production Deployment

### Option A: Self-Hosted Docker Compose (Recommended)

Run the full production stack including web application, PostgreSQL, and Redis:

```bash
# 1. Configure production environment
cp .env.example .env
# Edit .env with your domain, secrets, and database credentials

# 2. Build and launch containers in detached mode
docker compose -f docker-compose.prod.yml up -d --build

# 3. Apply Prisma database schema to production database
npx prisma db push
```

The stack automatically monitors container health via the `/api/health` endpoint and restarts on failure.

### Option B: Bare-Metal / VPS Node.js

```bash
npm ci
npx prisma generate
npm run build
npm run start
```

---

## Health Check & Telemetry

- **Endpoint**: `GET /api/health`
- **Response**: `{ "status": "healthy", "uptime": ..., "timestamp": ..., "database": "connected" }`
- **Usage**: Suitable for cloud load balancers, Kubernetes probes, Uptime Kuma, and Docker container healthchecks.

