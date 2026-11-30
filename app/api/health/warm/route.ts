import { NextResponse, type NextRequest } from "next/server"

import { authorizeCronRequest } from "@/lib/cron/authorize-cron-request"
import { warmDatabase } from "@/lib/db-warmup"
import { prisma } from "@/lib/prisma"
import { clearPrismaCircuit } from "@/lib/prisma-circuit-breaker"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/**
 * Post-deploy database wake-up (lib/db-warmup.ts) — called by .github/workflows/post-deploy-warm.yml once Vercel reports
 * a successful Production deployment:
 *   curl -fsS -H "Authorization: Bearer $CRON_SECRET" https://affisell.com/api/health/warm
 *
 * - Strictly read-only: `SELECT 1`, nothing else (it used to also count listings — a table scan nobody needed).
 * - Bounded: ≤ 4 attempts × 5 s with 1/2/4 s pauses (≈ 27 s worst case, under the 30 s maxDuration in vercel.json).
 * - Protected by CRON_SECRET: an open endpoint that wakes the database lets anyone keep a scale-to-zero compute awake.
 * - Never cached, never returns a message, a host or a secret: attempts with timings and `error.name` / Prisma code.
 */
export async function GET(req: NextRequest) {
  const denied = authorizeCronRequest(req)
  if (denied) return denied

  const result = await warmDatabase({
    runProbe: () => prisma.$queryRaw`SELECT 1`,
    onAttempt: (a) => console.log("[health/warm]", a.ok ? "ok" : "retry", { attempt: a.attempt, ms: a.ms, error: a.error }),
  })
  // This instance just proved the database answers: let its next queries through at once instead of waiting for the
  // circuit breaker (opened by an earlier cold-start failure) to time out on its own.
  if (result.ok) clearPrismaCircuit()
  console.log("[health/warm]", result.ok ? "warmed" : "failed", { attempts: result.attempts.length, total_ms: result.totalMs })

  return NextResponse.json(
    { ok: result.ok, attempts: result.attempts, totalMs: result.totalMs },
    { status: result.ok ? 200 : 503, headers: { "Cache-Control": "no-store" } },
  )
}
