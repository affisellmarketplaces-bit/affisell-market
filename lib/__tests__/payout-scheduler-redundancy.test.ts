import { readFileSync } from "node:fs"

import { describe, expect, it } from "vitest"

/**
 * 2026-12-02: GitHub Actions stopped creating runs at 17:07 UTC and the ONLY scheduler of the payout job was a GitHub
 * workflow. The job is now also scheduled by Vercel Cron (offset minutes 7/22/37/52, so the two schedulers rarely
 * start together). Two schedulers are safe ONLY because the job claims each attempt before any Stripe call — this
 * test pins both facts so neither is removed alone.
 */
describe("payout job — two independent schedulers, safe concurrency", () => {
  const vercel = JSON.parse(readFileSync("vercel.json", "utf8")) as { crons: Array<{ path: string; schedule: string }> }
  const workflow = readFileSync(".github/workflows/process-transfers.yml", "utf8")
  const job = readFileSync("lib/transfers/process-transfers.ts", "utf8")

  it("Vercel Cron schedules the payout job (does not depend on GitHub Actions)", () => {
    expect(vercel.crons).toContainEqual({ path: "/api/jobs/process-transfers", schedule: "7,22,37,52 * * * *" })
  })
  it("the GitHub workflow still schedules it (second, independent scheduler)", () => {
    expect(workflow).toMatch(/cron: "\*\/15 \* \* \* \*"/)
    expect(workflow).toContain("/api/jobs/process-transfers")
  })
  it("concurrency safety: every attempt is claimed (conditional update) before money leaves", () => {
    expect(job).toMatch(/Claim the attempt \(one run at a time\)/)
    expect(job).toMatch(/const claimed = await prisma\.transferAttempt\.updateMany\(/)
    expect(job).toMatch(/claimed\.count !== 1/)
  })
  it("the route accepts Vercel Cron's own auth (Authorization: Bearer CRON_SECRET)", () => {
    const route = readFileSync("app/api/jobs/process-transfers/route.ts", "utf8")
    expect(route).toMatch(/export async function GET/)
    expect(route).toMatch(/authorizeCronRequest\(req\)/)
  })
})
