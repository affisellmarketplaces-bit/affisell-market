import { NextResponse, type NextRequest } from "next/server"

import { authorizeCronRequest } from "@/lib/cron/authorize-cron-request"
import { warmDatabase } from "@/lib/db-warmup"
import { prisma } from "@/lib/prisma"
import { clearPrismaCircuit } from "@/lib/prisma-circuit-breaker"

/**
 * Database wake-up handler (lib/db-warmup.ts), shared by:
 *  - `/api/cron/warm-db` — what .github/workflows/post-deploy-warm.yml calls. It lives under `/api/cron/` because that
 *    prefix is exempt from the Humanoid Shield (proxy.ts `isShieldExemptPath`): the first production run (2026-11-30,
 *    17:38) got `403 Blocked by Affisell Humanoid Shield — BOT_UA curl` on `/api/health/warm`, like any server-to-server
 *    caller would. Being exempt from the shield is not being open: CRON_SECRET is checked below on every call.
 *  - `/api/health/warm` — kept for manual use from a browser-like client.
 *
 * - Strictly read-only: `SELECT 1`, nothing else.
 * - Bounded: ≤ 4 attempts × 5 s with 1/2/4 s pauses (≈ 27 s worst case, under the 30 s maxDuration in vercel.json).
 * - Protected by CRON_SECRET: an open endpoint that wakes the database lets anyone keep a scale-to-zero compute awake.
 * - Never cached, never returns a message, a host or a secret: attempts with timings and `error.name` / Prisma code.
 */
export async function handleDbWarm(req: NextRequest): Promise<NextResponse> {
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
