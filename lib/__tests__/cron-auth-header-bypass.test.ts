import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"

import { NextRequest } from "next/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * Security regression (2026-12-01): two crons trusted a client-supplied `x-vercel-cron` header as authentication.
 * Anyone could send it: `GET /api/cron/ing-manual-nudge?dry=1` then returned suppliers' names and e-mails (and without
 * `dry`, e-mailed them and posted Slack alerts); `GET /api/cron/legal-guardian` ran the legal scan and its Slack alert.
 * Every cron now goes through `authorizeCronRequest` (CRON_SECRET, timing-safe, refused on Vercel when missing).
 */
const calls = vi.hoisted(() => ({ nudge: 0, legal: 0 }))

vi.mock("@/lib/prisma", () => ({ prisma: {}, fulfillmentPrisma: {} }))
vi.mock("@/lib/ing/manual-supplier-nudge", () => ({
  loadManualSupplierNudgeCandidates: vi.fn(async () => {
    calls.nudge += 1
    return { candidates: [{ supplierId: "s1", email: "supplier@example.test", name: "Supplier", manualGroups: 1, totalItems: 1 }] }
  }),
}))
vi.mock("@/lib/ing/escalation", () => ({ checkEscalation: vi.fn(async () => []) }))
vi.mock("@/lib/cron/ing-manual-nudge", () => ({
  runIngManualNudgeCron: vi.fn(async () => ({ dryRun: true, groupsCount: 1, suppliers: [{ email: "supplier@example.test" }] })),
}))
vi.mock("@/lib/slack/send-ing-alert", () => ({ sendIngSlackAlert: vi.fn(async () => ({ ok: true })) }))
vi.mock("@/lib/legal/run-legal-scan", () => ({
  runLegalGuardianScan: vi.fn(async () => {
    calls.legal += 1
    return { stats: { scanned: 0 }, highRisk: [] }
  }),
}))
vi.mock("@/lib/slack/send-legal-alert", () => ({ sendLegalSlackAlert: vi.fn(async () => ({ ok: true })) }))

const SECRET = "test-cron-secret-0123456789"
const env = { ...process.env }
beforeEach(() => {
  calls.nudge = 0
  calls.legal = 0
  process.env.CRON_SECRET = SECRET
  process.env.VERCEL = "1"
})
afterEach(() => {
  process.env = { ...env }
})

const req = (path: string, headers: Record<string, string>) => new NextRequest(`https://affisell.test${path}`, { headers })

describe("ing-manual-nudge: a forged x-vercel-cron header opens nothing", () => {
  it("x-vercel-cron alone → 401, no supplier read, no data in the response", async () => {
    const { GET } = await import("@/app/api/cron/ing-manual-nudge/route")
    const res = await GET(req("/api/cron/ing-manual-nudge?dry=1", { "x-vercel-cron": "1" }))
    expect(res.status).toBe(401)
    expect(calls.nudge).toBe(0)
    expect(await res.text()).not.toContain("@")
  })

  it("the real secret still works (Vercel cron and GitHub Actions send Bearer CRON_SECRET)", async () => {
    const { GET } = await import("@/app/api/cron/ing-manual-nudge/route")
    const res = await GET(req("/api/cron/ing-manual-nudge?dry=1", { authorization: `Bearer ${SECRET}` }))
    expect(res.status).toBe(200)
    expect(calls.nudge).toBeGreaterThan(0)
  })

  it("on Vercel without CRON_SECRET the route is closed (503), even with the header", async () => {
    delete process.env.CRON_SECRET
    const { GET } = await import("@/app/api/cron/ing-manual-nudge/route")
    const res = await GET(req("/api/cron/ing-manual-nudge?dry=1", { "x-vercel-cron": "1" }))
    expect(res.status).toBe(503)
    expect(calls.nudge).toBe(0)
  })
})

describe("legal-guardian: a forged x-vercel-cron header opens nothing", () => {
  it("x-vercel-cron alone → 401 and no scan; the secret → the scan runs", async () => {
    const { GET } = await import("@/app/api/cron/legal-guardian/route")
    expect((await GET(req("/api/cron/legal-guardian?dry=1", { "x-vercel-cron": "1" }))).status).toBe(401)
    expect(calls.legal).toBe(0)
    expect((await GET(req("/api/cron/legal-guardian?dry=1", { "x-cron-secret": SECRET }))).status).toBe(200)
    expect(calls.legal).toBe(1)
  })
})

describe("INVARIANT — every cron route is gated by the shared CRON_SECRET check, none trusts x-vercel-cron", () => {
  const root = join(__dirname, "..", "..")
  function files(dir: string, out: string[] = []): string[] {
    for (const e of readdirSync(dir)) {
      if (e === "node_modules" || e === "__tests__") continue
      const p = join(dir, e)
      if (statSync(p).isDirectory()) files(p, out)
      else if (/\.(ts|tsx|mjs)$/.test(e)) out.push(p)
    }
    return out
  }

  it("no application code reads the x-vercel-cron header (it is client-controlled)", () => {
    const offenders = [...files(join(root, "app")), ...files(join(root, "lib"))].filter((f) =>
      /["'`]x-vercel-cron["'`]/i.test(readFileSync(f, "utf8")),
    )
    expect(offenders.map((f) => f.slice(root.length + 1))).toEqual([])
  })

  it("each app/api/cron/*/route.ts calls authorizeCronRequest / authorizeAdminOrCron / handleDbWarm before any work", () => {
    const dir = join(root, "app", "api", "cron")
    const missing: string[] = []
    for (const name of readdirSync(dir)) {
      const f = join(dir, name, "route.ts")
      try {
        statSync(f)
      } catch {
        continue
      }
      const src = readFileSync(f, "utf8")
      if (!/\b(authorizeCronRequest|authorizeAdminOrCron|handleDbWarm)\(/.test(src)) missing.push(`app/api/cron/${name}`)
    }
    expect(missing).toEqual([])
  })
})
